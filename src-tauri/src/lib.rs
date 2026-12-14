mod ai;
mod calendar;
mod contacts;
mod graph_search;
mod error;
mod imap;
mod oauth;
mod shared;
mod onedrive;
mod smtp;
mod store;

use error::{AppError, Result};
use serde::{Deserialize, Serialize};
use store::{Account, Settings, Store};
use tauri::{AppHandle, Manager, State};

const PAGE_SIZE: u32 = 50;
/// Messaggi scaricati per comando durante il prefetch
const PREFETCH_CHUNK: usize = 20;
/// Oltre questa dimensione (di solito allegati pesanti) si scarica solo all'apertura
const PREFETCH_MAX_SIZE: u32 = 5 * 1024 * 1024;
/// Copie complete tenute su disco per ogni cartella
const PREFETCH_KEEP: usize = 500;

struct App {
    store: Store,
    pool: imap::Pool,
    jobs: ai::Jobs,
    /// Accesso OAuth in attesa del browser: chiudere il canale lo annulla
    oauth_pending: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    /// Numero dell'ultima ricerca chiesta: quelle superate non interrogano il server
    search_gen: std::sync::atomic::AtomicU64,
    /// Account con la Posta in arrivo sotto IDLE
    watching: std::sync::Mutex<std::collections::HashSet<String>>,
}

/// Esegue un'operazione IMAP sulla corsia indicata, con un tempo massimo: se fallisce
/// o il server non risponde, butta la connessione e ritenta una volta su una nuova.
macro_rules! with_imap {
    ($app:expr, $acc:expr, $lane:expr, |$s:ident| $body:expr) => {{
        let mut conn = $app.pool.lane(&$acc.id, $lane).await;
        let mut retried = false;
        loop {
            let run = async {
                let $s = conn.session(&$acc).await?;
                $body
            };
            let res: Result<_> = tokio::time::timeout(imap::time_limit($lane), run).await.unwrap_or_else(|_| {
                Err(AppError::Io(std::io::Error::new(std::io::ErrorKind::TimedOut, "il server non risponde")))
            });
            if !matches!(res, Err(AppError::Imap(_) | AppError::Io(_))) {
                break res;
            }
            // Dopo un errore o un timeout la sessione può essere a metà di una risposta: non si riusa
            conn.invalidate();
            if retried {
                break res;
            }
            retried = true;
        }
    }};
}

// ---------- Account ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountView {
    #[serde(flatten)]
    account: Account,
}

#[tauri::command]
fn accounts_list(app: State<'_, App>) -> Vec<AccountView> {
    app.store.accounts().into_iter().map(|account| AccountView { account }).collect()
}

#[tauri::command]
async fn account_save(app: State<'_, App>, mut account: Account, password: Option<String>) -> Result<Account> {
    if account.id.is_empty() {
        account.id = uuid::Uuid::new_v4().to_string();
    }
    if account.is_oauth() {
        // Account OAuth: si modificano solo nome e firma, le credenziali restano i token
        let current = app.store.account(&account.id)?;
        let updated = Account { name: account.name, signature: account.signature, ..current };
        app.store.save_account(updated.clone())?;
        return Ok(updated);
    }
    let secret_key = format!("account:{}", account.id);
    let password = match password.filter(|p| !p.is_empty()) {
        Some(p) => p,
        None => store::get_secret(&secret_key)
            .map_err(|_| AppError::msg("Inserisci la password"))?,
    };
    // Verifica prima di salvare: niente account rotti in lista
    let cred = imap::Credential::Password(password.clone());
    let mut session = imap::connect(&account, &cred).await?;
    let _ = session.logout().await;
    smtp::test(&account, &cred)
        .await
        .map_err(|e| AppError::msg(format!("IMAP ok, ma SMTP non funziona: {e}")))?;

    store::set_secret(&secret_key, &password)?;
    app.pool.drop_account(&account.id).await;
    app.store.save_account(account.clone())?;
    Ok(account)
}

#[tauri::command]
fn oauth_available() -> Vec<&'static str> {
    oauth::available()
}

/// Apre il browser per il consenso, verifica IMAP e SMTP e salva l'account.
#[tauri::command]
async fn oauth_connect(handle: AppHandle, app: State<'_, App>, provider: String) -> Result<Account> {
    use tauri::Emitter;
    use tauri_plugin_opener::OpenerExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    // Un nuovo accesso sostituisce quello eventualmente rimasto in sospeso
    if let Ok(mut pending) = app.oauth_pending.lock() {
        *pending = Some(tx);
    }
    let auth = oauth::authorize(
        &provider,
        |url| {
            // Il frontend tiene l'indirizzo per "Riapri la pagina"
            let _ = handle.emit("oauth-url", url);
            handle
                .opener()
                .open_url(url, None::<&str>)
                .map_err(|e| AppError::msg(format!("Impossibile aprire il browser: {e}")))
        },
        rx,
    )
    .await?;
    let mut account = auth.account;
    // Stesso indirizzo già presente: si aggiorna quello invece di duplicarlo
    if let Some(existing) = app.store.accounts().into_iter().find(|a| a.email.eq_ignore_ascii_case(&account.email)) {
        let tokens = store::get_secret(&format!("oauth:{}", account.id))?;
        oauth::forget(&account.id);
        store::set_secret(&format!("oauth:{}", existing.id), &tokens)?;
        account = Account { id: existing.id, name: existing.name, signature: existing.signature, ..account };
    }
    let cred = imap::Credential::Token(auth.access_token);
    let check: Result<()> = async {
        let mut session = imap::connect(&account, &cred).await?;
        let _ = session.logout().await;
        match smtp::test(&account, &cred).await {
            Ok(()) => Ok(()),
            // SMTP autenticato spento (tipico nei tenant aziendali): basta che funzioni Graph
            Err(e) if account.auth == "oauth-microsoft" => oauth::graph_send_token(&account)
                .await
                .map(|_| ())
                .map_err(|_| e),
            Err(e) => Err(e),
        }
    }
    .await;
    if let Err(e) = check {
        if app.store.account(&account.id).is_err() {
            oauth::forget(&account.id);
        }
        return Err(e);
    }
    app.pool.drop_account(&account.id).await;
    app.store.save_account(account.clone())?;
    Ok(account)
}

/// Caselle condivise a cui l'account Microsoft ha accesso.
#[tauri::command]
async fn shared_mailboxes(app: State<'_, App>, account_id: String) -> Result<Vec<shared::SharedMailbox>> {
    let owner = app.store.account(&account_id)?;
    if owner.auth != "oauth-microsoft" || owner.shared_of.is_some() {
        return Err(AppError::msg("Le caselle condivise sono disponibili per gli account Microsoft 365"));
    }
    let token = oauth::directory_token(&owner)
        .await
        .map_err(|_| AppError::msg("Ricollega l'account Microsoft per cercare le caselle condivise"))?;
    shared::discover(&owner, &token).await
}

/// Attiva una casella condivisa: prova ad aprirla via IMAP e la salva come account.
#[tauri::command]
async fn shared_add(app: State<'_, App>, account_id: String, email: String, name: String) -> Result<Account> {
    let owner = app.store.account(&account_id)?;
    let email = email.trim().to_lowercase();
    if !email.contains('@') {
        return Err(AppError::msg("Indirizzo non valido"));
    }
    if let Some(existing) = app.store.accounts().into_iter().find(|a| a.email.eq_ignore_ascii_case(&email)) {
        return Ok(existing);
    }
    let account = shared::child(&owner, &email, name.trim());
    let cred = imap::credential(&account).await?;
    let mut session = imap::connect(&account, &cred).await.map_err(|_| {
        AppError::msg(format!("Non hai accesso a {email}: serve il permesso «Accesso completo» sulla casella"))
    })?;
    let _ = session.logout().await;
    app.store.save_account(account.clone())?;
    Ok(account)
}

#[tauri::command]
fn oauth_cancel(app: State<'_, App>) {
    if let Ok(mut pending) = app.oauth_pending.lock() {
        pending.take();
    }
}

#[tauri::command]
async fn account_remove(app: State<'_, App>, id: String) -> Result<()> {
    app.pool.drop_account(&id).await;
    app.store.remove_account(&id)
}

// ---------- Posta ----------

#[tauri::command]
async fn folders_list(app: State<'_, App>, account_id: String) -> Result<Vec<imap::Folder>> {
    let acc = app.store.account(&account_id)?;
    with_imap!(app, acc, "counts", |s| imap::folders(s).await)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessagePage {
    messages: Vec<imap::Envelope>,
    total: u32,
    has_more: bool,
    /// Per riusare la cache solo se gli UID valgono ancora (le cache vecchie non ce l'hanno)
    #[serde(default)]
    uid_validity: u32,
}

#[tauri::command]
fn messages_cached(app: State<'_, App>, account_id: String, folder: String) -> Option<MessagePage> {
    app.store.read_cache(&account_id, &folder)
}

#[tauri::command]
async fn messages_list(handle: AppHandle, app: State<'_, App>, account_id: String, folder: String, page: u32) -> Result<MessagePage> {
    let acc = app.store.account(&account_id)?;
    // Prima pagina: dei messaggi già in cache bastano i flag
    let (known, validity) = match page {
        0 => app.store.read_cache::<MessagePage>(&account_id, &folder).map_or((vec![], 0), |c| (c.messages, c.uid_validity)),
        _ => (vec![], 0),
    };
    let p = with_imap!(app, acc, "sync", |s| imap::list(s, &folder, page, PAGE_SIZE, &known, validity).await)?;
    // Pagine oltre le copie tenute su disco: verrebbero scaricate e subito potate
    if ((page + 1) * PAGE_SIZE) as usize <= PREFETCH_KEEP {
        let wanted = p
            .messages
            .iter()
            .filter(|m| m.size <= PREFETCH_MAX_SIZE)
            .map(|m| m.uid)
            .collect();
        tauri::async_runtime::spawn(prefetch(handle, acc, folder.clone(), wanted));
    }
    let result = MessagePage {
        has_more: (page + 1) * PAGE_SIZE < p.total,
        total: p.total,
        messages: p.messages,
        uid_validity: p.uid_validity,
    };
    if page == 0 {
        app.store.write_cache(&account_id, &folder, &result);
    }
    Ok(result)
}

#[tauri::command]
async fn messages_search(app: State<'_, App>, account_id: String, folder: String, query: String) -> Result<Vec<imap::Envelope>> {
    use std::sync::atomic::Ordering;
    let acc = app.store.account(&account_id)?;
    let gen = app.search_gen.fetch_add(1, Ordering::SeqCst) + 1;
    // Corsia dedicata: la ricerca non aspetta sincronizzazione, controlli della posta e conversazioni.
    // Se intanto è arrivata una ricerca più recente, questa esce senza toccare il server.
    // Microsoft 365: ricerca indicizzata con Graph invece della scansione lenta del testo via IMAP
    if acc.auth == "oauth-microsoft" {
        if let Ok(hits) = graph_search::search(&acc, &folder, &query).await {
            return with_imap!(app, acc, "search", |s| {
                if app.search_gen.load(Ordering::SeqCst) != gen {
                    return Ok(vec![]);
                }
                imap::by_message_ids(s, &folder, &hits).await
            });
        }
    }
    with_imap!(app, acc, "search", |s| {
        if app.search_gen.load(Ordering::SeqCst) != gen {
            return Ok(vec![]);
        }
        imap::search(s, &acc, &folder, &query).await
    })
}

/// Scarica in anticipo i messaggi completi della lista, su una connessione tutta sua e i più
/// recenti per primi: aprirli poi non aspetta il server.
async fn prefetch(handle: AppHandle, acc: Account, folder: String, mut uids: Vec<u32>) {
    let app = handle.state::<App>();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    let done: Result<()> = async { with_imap!(app, acc, "prefetch", |s| {
        let validity = imap::uid_validity(s, &folder).await?;
        app.store.check_bodies(&acc.id, &folder, validity);
        let todo: Vec<u32> = uids.iter().copied().filter(|u| !app.store.has_body(&acc.id, &folder, *u)).collect();
        for chunk in todo.chunks(PREFETCH_CHUNK) {
            imap::bodies(s, chunk, |uid, raw| app.store.write_body(&acc.id, &folder, uid, raw)).await?;
        }
        Ok(())
    }) }
    .await;
    if done.is_ok() {
        app.store.prune_bodies(&acc.id, &folder, PREFETCH_KEEP);
    }
}

/// Il messaggio grezzo: dalla copia su disco se c'è, altrimenti dal server.
async fn raw_message(app: &App, acc: &Account, folder: &str, uid: u32) -> Result<Vec<u8>> {
    if let Some(raw) = app.store.read_body(&acc.id, folder, uid) {
        return Ok(raw);
    }
    with_imap!(app, acc, "ui", |s| imap::fetch_raw(s, folder, uid).await.map(|r| r.bytes))
}

/// Tiene allineata la cache su disco, così al riavvio non ricompaiono stati vecchi.
fn patch_cache(app: &App, account_id: &str, folder: &str, uids: &[u32], f: impl Fn(&mut imap::Envelope)) {
    if let Some(mut page) = app.store.read_cache::<MessagePage>(account_id, folder) {
        page.messages.iter_mut().filter(|m| uids.contains(&m.uid)).for_each(&f);
        app.store.write_cache(account_id, folder, &page);
    }
}

/// Messaggi della stessa conversazione in un'altra cartella (le proprie risposte in Inviata).
#[tauri::command]
async fn thread_related(app: State<'_, App>, account_id: String, folder: String, ids: Vec<String>) -> Result<Vec<imap::Envelope>> {
    let acc = app.store.account(&account_id)?;
    with_imap!(app, acc, "sync", |s| imap::related(s, &folder, &ids).await)
}

#[tauri::command]
async fn message_get(handle: AppHandle, app: State<'_, App>, account_id: String, folder: String, uid: u32) -> Result<imap::FullMessage> {
    let acc = app.store.account(&account_id)?;
    let msg = match app.store.read_body(&account_id, &folder, uid) {
        Some(raw) => {
            let mut msg = imap::parse_full(&raw, uid)?;
            let known = app
                .store
                .read_cache::<MessagePage>(&account_id, &folder)
                .and_then(|p| p.messages.into_iter().find(|m| m.uid == uid));
            msg.flagged = known.as_ref().is_some_and(|m| m.flagged);
            // Letto sul server in sottofondo: la lettura non aspetta la rete
            if !known.is_some_and(|m| m.seen) {
                let folder = folder.clone();
                tauri::async_runtime::spawn(async move {
                    let app = handle.state::<App>();
                    let _: Result<()> = async { with_imap!(app, acc, "ui", |s| imap::set_flag(s, &folder, &[uid], "seen", true).await) }.await;
                });
            }
            msg
        }
        None => with_imap!(app, acc, "ui", |s| imap::message(s, &folder, uid).await)?,
    };
    patch_cache(&app, &account_id, &folder, &[uid], |m| m.seen = true);
    Ok(msg)
}

/// Non letti di una cartella, contati sulla stessa connessione che ha appena
/// salvato letture e spostamenti: il numero riflette sempre l'ultima modifica.
#[tauri::command]
async fn folder_unseen(app: State<'_, App>, account_id: String, folder: String) -> Result<u32> {
    let acc = app.store.account(&account_id)?;
    // Prima si aspetta che letture e spostamenti già chiesti siano salvati (la corsia "ui" è in ordine),
    // poi si conta altrove: il conteggio è lento su Exchange e non deve bloccare le azioni successive
    drop(app.pool.lane(&acc.id, "ui").await);
    with_imap!(app, acc, "counts", |s| imap::unseen_count(s, &folder).await)
}

#[tauri::command]
async fn message_flag(app: State<'_, App>, account_id: String, folder: String, uids: Vec<u32>, flag: String, value: bool) -> Result<()> {
    let acc = app.store.account(&account_id)?;
    with_imap!(app, acc, "ui", |s| imap::set_flag(s, &folder, &uids, &flag, value).await)?;
    patch_cache(&app, &account_id, &folder, &uids, |m| match flag.as_str() {
        "seen" => m.seen = value,
        "flagged" => m.flagged = value,
        _ => {}
    });
    Ok(())
}

#[tauri::command]
async fn message_move(app: State<'_, App>, account_id: String, folder: String, uids: Vec<u32>, dest: String) -> Result<()> {
    let acc = app.store.account(&account_id)?;
    with_imap!(app, acc, "ui", |s| imap::move_to(s, &folder, &uids, &dest).await)?;
    drop_from_cache(&app, &account_id, &folder, &uids);
    Ok(())
}

/// Filtri della lista cercati sul server: unread | flagged | attachments | tome.
#[tauri::command]
async fn messages_filter(app: State<'_, App>, account_id: String, folder: String, filter: String) -> Result<Vec<imap::Envelope>> {
    let acc = app.store.account(&account_id)?;
    with_imap!(app, acc, "search", |s| imap::filter(s, &acc, &folder, &filter).await)
}

#[tauri::command]
async fn folder_mark_read(app: State<'_, App>, account_id: String, folder: String) -> Result<()> {
    let acc = app.store.account(&account_id)?;
    with_imap!(app, acc, "ui", |s| imap::mark_all_seen(s, &folder).await)?;
    if let Some(mut page) = app.store.read_cache::<MessagePage>(&account_id, &folder) {
        page.messages.iter_mut().for_each(|m| m.seen = true);
        app.store.write_cache(&account_id, &folder, &page);
    }
    Ok(())
}

/// Pulisci: tutti i messaggi di un mittente nella cartella vanno in `dest`. Restituisce quanti.
#[tauri::command]
async fn messages_sweep(app: State<'_, App>, account_id: String, folder: String, sender: String, dest: String) -> Result<u32> {
    let acc = app.store.account(&account_id)?;
    let uids = with_imap!(app, acc, "ui", |s| imap::sweep(s, &folder, &sender, &dest).await)?;
    drop_from_cache(&app, &account_id, &folder, &uids);
    Ok(uids.len() as u32)
}

/// Cartella di primo livello (es. per i messaggi posticipati), creata se manca.
#[tauri::command]
async fn folder_ensure(app: State<'_, App>, account_id: String, name: String) -> Result<String> {
    let acc = app.store.account(&account_id)?;
    with_imap!(app, acc, "ui", |s| imap::ensure_folder(s, &name).await)
}

#[tauri::command]
async fn message_find(app: State<'_, App>, account_id: String, folder: String, message_id: String) -> Result<Option<u32>> {
    let acc = app.store.account(&account_id)?;
    with_imap!(app, acc, "ui", |s| imap::find_uid(s, &folder, &message_id).await)
}

#[tauri::command]
fn local_get(app: State<'_, App>, name: String) -> Result<serde_json::Value> {
    app.store.local_get(&name)
}

#[tauri::command]
fn local_set(app: State<'_, App>, name: String, value: serde_json::Value) -> Result<()> {
    app.store.local_set(&name, &value)
}

fn drop_from_cache(app: &App, account_id: &str, folder: &str, uids: &[u32]) {
    if let Some(mut page) = app.store.read_cache::<MessagePage>(account_id, folder) {
        page.messages.retain(|m| !uids.contains(&m.uid));
        app.store.write_cache(account_id, folder, &page);
    }
}

#[tauri::command]
async fn message_delete_forever(app: State<'_, App>, account_id: String, folder: String, uids: Vec<u32>) -> Result<()> {
    let acc = app.store.account(&account_id)?;
    with_imap!(app, acc, "ui", |s| imap::delete_forever(s, &folder, &uids).await)?;
    drop_from_cache(&app, &account_id, &folder, &uids);
    Ok(())
}

/// Salva l'allegato in Download (senza sovrascrivere) e restituisce il percorso.
#[tauri::command]
async fn attachment_save(handle: AppHandle, app: State<'_, App>, account_id: String, folder: String, uid: u32, index: usize) -> Result<String> {
    let acc = app.store.account(&account_id)?;
    let (name, bytes) = imap::attachment(&raw_message(&app, &acc, &folder, uid).await?, index)?;
    save_download(&handle, &name, &bytes).await
}

/// Salva il messaggio intero come file .eml in Download.
#[tauri::command]
async fn message_save_eml(handle: AppHandle, app: State<'_, App>, account_id: String, folder: String, uid: u32, name: String) -> Result<String> {
    let acc = app.store.account(&account_id)?;
    let raw = raw_message(&app, &acc, &folder, uid).await?;
    let base: String = name.chars().filter(|c| !c.is_control()).take(80).collect();
    let base = match base.trim() {
        "" => "messaggio",
        b => b,
    };
    save_download(&handle, &format!("{base}.eml"), &raw).await
}

/// Scrive in Download senza sovrascrivere ("nome (1).ext"…) e restituisce il percorso.
async fn save_download(handle: &AppHandle, name: &str, bytes: &[u8]) -> Result<String> {
    let dir = handle
        .path()
        .download_dir()
        .map_err(|_| AppError::msg("Cartella Download non trovata"))?;
    let safe: String = name
        .chars()
        .map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c })
        .collect();
    let path = std::path::Path::new(&safe);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("allegato").to_string();
    let ext = path.extension().and_then(|s| s.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
    let mut target = dir.join(&safe);
    let mut n = 1;
    while target.exists() {
        target = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    tokio::fs::write(&target, bytes).await?;
    Ok(target.to_string_lossy().into_owned())
}

/// Stampa la finestra (su macOS window.print() della webview non funziona).
#[tauri::command]
fn print_page(window: tauri::WebviewWindow) -> Result<()> {
    window.print().map_err(|e| AppError::msg(format!("Stampa non riuscita: {e}")))
}

#[tauri::command]
async fn mail_send(app: State<'_, App>, account_id: String, mut draft: smtp::Draft, sent_folder: Option<String>) -> Result<()> {
    let acc = app.store.account(&account_id)?;
    // Inoltro: gli allegati originali si prendono dal server, non passano dalla webview
    if let Some(fwd) = draft.forward_of.take() {
        let src = match fwd.account_id.as_deref() {
            Some(id) if id != acc.id => app.store.account(id)?,
            _ => acc.clone(),
        };
        let originals = imap::all_attachments(&raw_message(&app, &src, &fwd.folder, fwd.uid).await?)?;
        draft.attachments.extend(originals);
    }
    // Account Microsoft: invio via Graph, che funziona anche con l'SMTP autenticato spento.
    // Se manca il consenso a Mail.Send (es. account personali) si ripiega su SMTP.
    if acc.auth == "oauth-microsoft" {
        if let Ok(token) = oauth::graph_send_token(&acc).await {
            let (_, raw) = smtp::build(&acc, &draft, true)?;
            if raw.len() > smtp::GRAPH_MAX_MIME {
                share_large_attachments(&acc, &token, &mut draft, raw.len()).await?;
            }
            let (_, raw) = smtp::build(&acc, &draft, true)?;
            return smtp::graph_send(&token, &raw, acc.shared_of.as_ref().map(|_| acc.email.as_str())).await;
        }
    }
    let cred = imap::credential(&acc).await?;
    let (msg, raw) = smtp::build(&acc, &draft, false)?;
    smtp::send(&acc, &cred, msg).await?;
    // Gmail e Outlook.com salvano da soli la copia inviata
    let auto_saves = ["gmail", "googlemail", "outlook.office365", "office365"]
        .iter()
        .any(|h| acc.smtp_host.contains(h));
    if let (Some(folder), false) = (sent_folder, auto_saves) {
        let _ = with_imap!(app, acc, "ui", |s| imap::append(s, &folder, &raw).await);
    }
    Ok(())
}

/// Connessione in IDLE sulla Posta in arrivo dell'account: appena il server segnala una novità
/// l'interfaccia ricontrolla, invece di aspettare il giro da 60 secondi. Una sola per account.
#[tauri::command]
fn inbox_watch(handle: AppHandle, app: State<'_, App>, account_id: String) {
    if !app.watching.lock().unwrap().insert(account_id.clone()) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        use tauri::Emitter;
        // Finché l'account esiste: se la connessione cade dopo un po' si riapre subito,
        // se cade appena aperta si aspetta (rete assente, accesso da ricollegare)
        while let Ok(acc) = handle.state::<App>().store.account(&account_id) {
            let started = std::time::Instant::now();
            match imap::watch_inbox(&acc, || {
                let _ = handle.emit("inbox-changed", &account_id);
            })
            .await
            {
                Ok(()) => break,
                Err(_) if started.elapsed() > std::time::Duration::from_secs(60) => {}
                Err(_) => tokio::time::sleep(std::time::Duration::from_secs(30)).await,
            }
        }
        handle.state::<App>().watching.lock().unwrap().remove(&account_id);
    });
}

#[tauri::command]
async fn inbox_check(handle: AppHandle, app: State<'_, App>, account_id: String, after_uid: Option<u32>) -> Result<imap::InboxCheck> {
    let acc = app.store.account(&account_id)?;
    let res = with_imap!(app, acc, "counts", |s| imap::inbox_check(s, after_uid).await)?;
    // La posta appena arrivata è già pronta quando apri la notifica
    let wanted: Vec<u32> = res.new.iter().filter(|m| m.size <= PREFETCH_MAX_SIZE).map(|m| m.uid).collect();
    if !wanted.is_empty() {
        tauri::async_runtime::spawn(prefetch(handle, acc, "INBOX".into(), wanted));
    }
    Ok(res)
}

/// Sposta su OneDrive gli allegati più grandi finché il messaggio rientra nel limite di Graph,
/// e mette i link nel corpo al posto del segnaposto.
async fn share_large_attachments(acc: &Account, token: &str, draft: &mut smtp::Draft, mut size: usize) -> Result<()> {
    let recipients: Vec<String> = draft
        .to
        .iter()
        .chain(&draft.cc)
        .chain(&draft.bcc)
        .filter_map(|r| r.trim().parse::<lettre::message::Mailbox>().ok())
        .map(|m| m.email.to_string())
        .collect();
    let my_domain = acc.email.rsplit('@').next().unwrap_or_default().to_lowercase();
    let same_org = !recipients.is_empty()
        && recipients.iter().all(|r| r.rsplit('@').next().unwrap_or_default().to_lowercase() == my_domain);

    let mut order: Vec<usize> = (0..draft.attachments.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(draft.attachments[i].data.len()));
    let mut moved = Vec::new();
    for i in order {
        if size <= smtp::GRAPH_MAX_MIME * 9 / 10 {
            break;
        }
        size = size.saturating_sub(draft.attachments[i].data.len());
        moved.push(i);
    }
    let mut shared = Vec::new();
    for &i in &moved {
        shared.push(onedrive::upload_and_share(token, &draft.attachments[i], &recipients, same_org).await?);
    }
    moved.sort_unstable_by(|a, b| b.cmp(a));
    for i in moved {
        draft.attachments.remove(i);
    }
    if !shared.is_empty() {
        let html = onedrive::links_html(&shared);
        draft.html = if draft.html.contains(smtp::LINKS_HTML_MARK) {
            draft.html.replacen(smtp::LINKS_HTML_MARK, &html, 1)
        } else {
            format!("{}{html}", draft.html)
        };
        let text = onedrive::links_text(&shared);
        draft.text = if draft.text.contains(smtp::LINKS_TEXT_MARK) {
            draft.text.replacen(smtp::LINKS_TEXT_MARK, &text, 1)
        } else {
            format!("{}\n\n{text}", draft.text)
        };
    }
    Ok(())
}

/// Destinatari suggeriti dalla rubrica dell'account da cui si invia.
#[tauri::command]
async fn contacts_search(app: State<'_, App>, account_id: String, query: String) -> Result<Vec<contacts::Contact>> {
    let acc = app.store.account(&account_id)?;
    contacts::search(&acc, &query).await
}

// ---------- Calendario ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CalendarResult {
    events: Vec<calendar::CalEvent>,
    accounts: Vec<calendar::AccountCalendar>,
}

/// Eventi di tutti gli account nell'intervallo, chiesti in parallelo.
#[tauri::command]
async fn calendar_events(app: State<'_, App>, start: i64, end: i64) -> Result<CalendarResult> {
    let accounts = app.store.accounts();
    let results = futures::future::join_all(accounts.iter().map(|a| calendar::events(a, start, end))).await;
    let mut out = CalendarResult { events: vec![], accounts: vec![] };
    for (acc, r) in accounts.iter().zip(results) {
        let (status, message) = match r {
            Ok(evs) => {
                out.events.extend(evs);
                ("ok", None)
            }
            Err(e) if e.to_string() == "unsupported" => ("unsupported", None),
            Err(e) => ("error", Some(e.to_string())),
        };
        out.accounts.push(calendar::AccountCalendar { account_id: acc.id.clone(), status: status.into(), message });
    }
    out.events.sort_by_key(|e| e.start);
    Ok(out)
}

// ---------- AI ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AiState {
    settings: Settings,
    has_anthropic_key: bool,
    has_openai_key: bool,
}

#[tauri::command]
fn settings_get(app: State<'_, App>) -> AiState {
    AiState {
        settings: app.store.settings(),
        has_anthropic_key: store::has_secret(&ai::key_name("anthropic")),
        has_openai_key: store::has_secret(&ai::key_name("openai")),
    }
}

#[tauri::command]
fn settings_save(app: State<'_, App>, settings: Settings) -> Result<()> {
    app.store.save_settings(&settings)
}

#[tauri::command]
fn ai_key_set(provider: String, key: String) -> Result<()> {
    let name = ai::key_name(&provider);
    if key.trim().is_empty() {
        let _ = store::delete_secret(&name);
        Ok(())
    } else {
        store::set_secret(&name, key.trim())
    }
}

#[tauri::command]
async fn ai_models(app: State<'_, App>, provider: String) -> Result<Vec<String>> {
    if provider == "local" {
        return Ok(ai::local_status(&app.store.settings()).await.models.into_iter().map(|m| m.name).collect());
    }
    let key = store::get_secret(&ai::key_name(&provider))
        .map_err(|_| AppError::msg("Prima inserisci la chiave API"))?;
    ai::models(&provider, &key, &app.store.settings()).await
}

#[tauri::command]
fn ai_run(
    handle: AppHandle,
    app: State<'_, App>,
    id: String,
    system: String,
    prompt: Option<String>,
    messages: Option<Vec<ai::ChatMsg>>,
) -> Result<()> {
    let settings = app.store.settings();
    // L'AI locale non ha chiavi
    let key = if settings.ai_provider == "local" {
        String::new()
    } else {
        store::get_secret(&ai::key_name(&settings.ai_provider)).map_err(|_| {
            AppError::msg("Nessuna chiave API: aprila nelle Impostazioni → Assistente")
        })?
    };
    let messages = messages.unwrap_or_else(|| {
        vec![ai::ChatMsg { role: "user".into(), content: prompt.unwrap_or_default() }]
    });
    ai::start(handle, &app.jobs, id, system, messages, settings, key);
    Ok(())
}

#[tauri::command]
async fn local_ai_status(app: State<'_, App>) -> Result<ai::LocalStatus> {
    Ok(ai::local_status(&app.store.settings()).await)
}

#[tauri::command]
fn local_ai_pull(handle: AppHandle, app: State<'_, App>, model: String) {
    let settings = app.store.settings();
    tauri::async_runtime::spawn(ai::pull(handle, settings, model));
}

#[tauri::command]
fn ai_cancel(app: State<'_, App>, id: String) {
    ai::cancel(&app.jobs, &id);
}

/// Link aperti dalle email: il web nel browser, mailto nel composer di Cobalto.
fn open_external(handle: &AppHandle, url: &tauri::Url) {
    use tauri::Emitter;
    use tauri_plugin_opener::OpenerExt;
    match url.scheme() {
        "mailto" => {
            let to = url.path().to_string();
            let _ = handle.emit("compose-to", to);
        }
        "http" | "https" => {
            let _ = handle.opener().open_url(url.as_str(), None::<&str>);
        }
        _ => {}
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let config = app.path().app_config_dir()?;
            let cache = app.path().app_cache_dir()?;
            app.manage(App {
                store: Store::new(config, cache),
                pool: imap::Pool::default(),
                jobs: ai::Jobs::default(),
                oauth_pending: Default::default(),
                search_gen: Default::default(),
                watching: Default::default(),
            });
            // La finestra si crea qui (create: false nella config) per poter intercettare i link:
            // l'iframe delle email non ha script, quindi un clic su un link chiede una nuova finestra
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or("finestra main mancante nella configurazione")?;
            let handle = app.handle().clone();
            tauri::WebviewWindowBuilder::from_config(app, &config)?
                .on_new_window(move |url, _| {
                    open_external(&handle, &url);
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            accounts_list,
            account_save,
            account_remove,
            oauth_available,
            oauth_connect,
            oauth_cancel,
            shared_mailboxes,
            shared_add,
            inbox_check,
            inbox_watch,
            calendar_events,
            contacts_search,
            folders_list,
            messages_cached,
            messages_list,
            messages_search,
            message_get,
            message_flag,
            thread_related,
            folder_unseen,
            message_move,
            message_delete_forever,
            attachment_save,
            mail_send,
            messages_filter,
            folder_mark_read,
            messages_sweep,
            folder_ensure,
            message_find,
            message_save_eml,
            print_page,
            local_get,
            local_set,
            settings_get,
            settings_save,
            ai_key_set,
            ai_models,
            ai_run,
            ai_cancel,
            local_ai_status,
            local_ai_pull,
        ])
        .run(tauri::generate_context!())
        .expect("errore avvio Cobalto");
}
