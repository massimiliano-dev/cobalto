//! Accesso IMAP: un piccolo pool di connessioni persistenti per account.
//!
//! Ogni account ha più "corsie", ognuna con la sua connessione, così niente aspetta il resto:
//! `sync` (liste e conversazioni), `ui` (apertura messaggi, flag, spostamenti), `search`,
//! `prefetch` (messaggi completi scaricati in anticipo) e `counts` (non letti: su Exchange
//! contarli richiede secondi).

use crate::error::{AppError, Result};
use crate::store::Account;
use async_imap::types::{Fetch, Flag, NameAttribute};
use async_native_tls::TlsStream;
use base64::Engine;
use futures::TryStreamExt;
use mail_parser::{MessageParser, MimeHeaders, PartType};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio::time::timeout;

type ImapSession = async_imap::Session<TlsStream<TcpStream>>;

// Solo le intestazioni che servono alla lista: su Microsoft 365 l'intestazione intera
// (Received, ARC, X-MS-…) supera spesso i 10 KB per messaggio
const LIST_ITEMS: &str = "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES MIME-VERSION CONTENT-TYPE CONTENT-TRANSFER-ENCODING IMPORTANCE X-PRIORITY PRIORITY LIST-ID LIST-UNSUBSCRIBE PRECEDENCE AUTO-SUBMITTED)] BODY.PEEK[TEXT]<0.4096>)";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Addr {
    pub name: String,
    pub email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    pub uid: u32,
    pub subject: String,
    pub from: Addr,
    pub to: Vec<Addr>,
    pub date: i64,
    pub preview: String,
    pub seen: bool,
    pub flagged: bool,
    pub answered: bool,
    pub has_attachments: bool,
    pub size: u32,
    /// Per le conversazioni (default: le cache scritte prima non li hanno)
    #[serde(default)]
    pub message_id: String,
    /// In-Reply-To + References: i messaggi a cui questo risponde
    #[serde(default)]
    pub parents: Vec<String>,
    /// Priorità alta
    #[serde(default)]
    pub important: bool,
    /// Posta di massa (newsletter, notifiche automatiche): finisce in "Altra"
    #[serde(default)]
    pub bulk: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub index: usize,
    pub name: String,
    pub mime: String,
    pub size: usize,
    pub inline: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullMessage {
    pub uid: u32,
    pub subject: String,
    pub from: Addr,
    pub to: Vec<Addr>,
    pub cc: Vec<Addr>,
    pub reply_to: Vec<Addr>,
    pub date: i64,
    pub flagged: bool,
    pub html: Option<String>,
    pub text: Option<String>,
    pub attachments: Vec<Attachment>,
    pub message_id: Option<String>,
    pub references: Vec<String>,
    pub list_unsubscribe: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    /// Nome IMAP grezzo, da usare nei comandi
    pub path: String,
    /// Nome leggibile (UTF-7 modificato decodificato)
    pub name: String,
    pub depth: usize,
    /// inbox | sent | drafts | trash | junk | archive | all | flagged | ""
    pub role: String,
    pub unseen: u32,
}

#[derive(Default)]
pub struct Conn {
    session: Option<ImapSession>,
    last_used: Option<Instant>,
}

#[derive(Default)]
pub struct Pool {
    conns: Mutex<HashMap<String, Arc<Mutex<Conn>>>>,
}

impl Pool {
    pub async fn lane(&self, account_id: &str, lane: &str) -> OwnedMutexGuard<Conn> {
        let conn = {
            let mut map = self.conns.lock().await;
            map.entry(format!("{account_id}:{lane}"))
                .or_default()
                .clone()
        };
        conn.lock_owned().await
    }

    pub async fn drop_account(&self, account_id: &str) {
        let mut map = self.conns.lock().await;
        map.retain(|k, _| !k.starts_with(&format!("{account_id}:")));
    }
}

/// Credenziale pronta all'uso: password oppure access token OAuth.
pub enum Credential {
    Password(String),
    Token(String),
}

struct XOAuth2(String);

impl async_imap::Authenticator for XOAuth2 {
    type Response = String;
    fn process(&mut self, challenge: &[u8]) -> String {
        // Al primo giro si invia la stringa; se il server risponde con un errore
        // (challenge non vuota) si manda una risposta vuota per chiudere lo scambio
        if challenge.is_empty() { std::mem::take(&mut self.0) } else { String::new() }
    }
}

pub async fn credential(acc: &Account) -> Result<Credential> {
    if acc.is_oauth() {
        crate::oauth::access_token(acc).await.map(Credential::Token)
    } else {
        crate::store::get_secret(&format!("account:{}", acc.id)).map(Credential::Password)
    }
}

pub async fn connect(acc: &Account, cred: &Credential) -> Result<ImapSession> {
    let fut = async {
        let tcp = TcpStream::connect((acc.imap_host.as_str(), acc.imap_port)).await?;
        let tls = async_native_tls::connect(acc.imap_host.as_str(), tcp).await?;
        let mut client = async_imap::Client::new(tls);
        // Saluto iniziale del server
        client
            .read_response()
            .await?
            .ok_or_else(|| AppError::msg("Il server ha chiuso la connessione"))?;
        let session = match cred {
            Credential::Password(p) => client.login(&acc.username, p).await,
            Credential::Token(t) => {
                client
                    .authenticate("XOAUTH2", XOAuth2(crate::oauth::xoauth2(&acc.username, t)))
                    .await
            }
        }
        .map_err(|(e, _)| AppError::msg(login_hint(acc, &e.to_string())))?;
        Ok::<_, AppError>(session)
    };
    timeout(Duration::from_secs(25), fut)
        .await
        .map_err(|_| AppError::msg(format!("Timeout collegandosi a {}", acc.imap_host)))?
}

fn login_hint(acc: &Account, err: &str) -> String {
    // Gli errori async-imap sono del tipo `no response: code: Some(Alert), info: Some("…")`
    let info = err
        .split_once("info: Some(\"")
        .and_then(|(_, rest)| rest.rsplit_once("\")"))
        .map(|(text, _)| text.replace("\\\"", "\""))
        .unwrap_or_else(|| err.to_string());
    let microsoft = acc.imap_host.contains("office365") || acc.imap_host.contains("outlook");
    let google = acc.imap_host.contains("gmail");
    if google && info.contains("Application-specific password") {
        "Gmail non accetta la password normale: crea una «password per le app» su myaccount.google.com/apppasswords (serve la verifica in due passaggi) oppure usa «Accedi con Google».".into()
    } else if google && info.to_lowercase().contains("invalid credentials") {
        "Gmail ha rifiutato le credenziali: controlla la password per le app (16 lettere, senza spazi) oppure usa «Accedi con Google».".into()
    } else if microsoft && acc.is_oauth() {
        format!("Microsoft ha rifiutato l'accesso IMAP ({info}). Di solito significa che IMAP è disattivato per questa casella: va abilitato dall'amministratore di Microsoft 365.")
    } else if microsoft {
        "Microsoft non accetta più le password per IMAP, né per gli account personali né per quelli aziendali: usa «Accedi con Microsoft».".into()
    } else {
        format!("Accesso rifiutato: {info}")
    }
}

/// Tempo massimo di un'operazione: oltre, la connessione è da considerare persa
/// (capita con Exchange: senza limite un comando restava appeso per 5-10 minuti).
pub fn time_limit(lane: &str) -> Duration {
    Duration::from_secs(match lane {
        "ui" => 120,             // apertura di messaggi con allegati grandi
        "sync" | "counts" => 30, // elenchi e conteggi: di solito 1-3 secondi
        _ => 60,                 // ricerca e prefetch (che salva man mano: non perde lavoro)
    })
}

impl Conn {
    /// Restituisce una sessione valida, riconnettendo se quella esistente è caduta.
    pub async fn session(&mut self, acc: &Account) -> Result<&mut ImapSession> {
        let stale = self
            .last_used
            .map(|t| t.elapsed() > Duration::from_secs(45))
            .unwrap_or(true);
        if stale {
            if let Some(s) = self.session.as_mut() {
                let alive = matches!(timeout(Duration::from_secs(6), s.noop()).await, Ok(Ok(())));
                if !alive {
                    self.session = None;
                }
            }
        }
        if self.session.is_none() {
            let cred = credential(acc).await?;
            self.session = Some(connect(acc, &cred).await?);
        }
        self.last_used = Some(Instant::now());
        Ok(self.session.as_mut().expect("sessione appena creata"))
    }

    /// Da chiamare quando un comando fallisce: la prossima richiesta riconnette.
    pub fn invalidate(&mut self) {
        self.session = None;
    }
}

// ---------- Cartelle ----------

pub async fn folders(s: &mut ImapSession) -> Result<Vec<Folder>> {
    let names: Vec<_> = s.list(Some(""), Some("*")).await?.try_collect().await?;
    let mut out = Vec::new();
    for n in &names {
        let attrs = n.attributes();
        if attrs.iter().any(|a| matches!(a, NameAttribute::NoSelect)) {
            continue;
        }
        let path = n.name().to_string();
        let delim = n.delimiter().unwrap_or("/");
        let decoded = decode_mutf7(&path);
        let mut role = attrs
            .iter()
            .find_map(|a| match a {
                NameAttribute::Sent => Some("sent"),
                NameAttribute::Drafts => Some("drafts"),
                NameAttribute::Trash => Some("trash"),
                NameAttribute::Junk => Some("junk"),
                NameAttribute::Archive => Some("archive"),
                NameAttribute::All => Some("all"),
                NameAttribute::Flagged => Some("flagged"),
                _ => None,
            })
            .unwrap_or("")
            .to_string();
        if path.eq_ignore_ascii_case("INBOX") {
            role = "inbox".into();
        }
        let leaf = decoded.rsplit(delim).next().unwrap_or(&decoded).to_string();
        if role.is_empty() {
            role = guess_role(&leaf).into();
        }
        // "INBOX.Sent" (Aruba, Dovecot…) non è davvero annidata dal punto di vista dell'utente
        let rel = decoded
            .strip_prefix(&format!("INBOX{delim}"))
            .unwrap_or(&decoded);
        let depth = if role.is_empty() { rel.matches(delim).count() } else { 0 };
        out.push(Folder { path, name: leaf, depth, role, unseen: 0 });
    }
    // Evita doppioni di ruolo (es. due cartelle "Sent"): tiene la prima, le altre tornano normali
    let mut seen_roles = std::collections::HashSet::new();
    for f in out.iter_mut() {
        if !f.role.is_empty() && !seen_roles.insert(f.role.clone()) {
            f.role.clear();
        }
    }
    out.sort_by(|a, b| {
        role_rank(&a.role)
            .cmp(&role_rank(&b.role))
            .then_with(|| a.path.to_lowercase().cmp(&b.path.to_lowercase()))
    });
    // Conteggio non letti solo dove serve davvero
    for f in out.iter_mut() {
        if f.role == "inbox" {
            if let Ok(n) = unseen_count(s, &f.path).await {
                f.unseen = n;
            }
        } else if f.role.is_empty() {
            if let Ok(mb) = s.status(&f.path, "(UNSEEN)").await {
                f.unseen = mb.unseen.unwrap_or(0);
            }
        }
    }
    Ok(out)
}

fn role_rank(role: &str) -> u8 {
    match role {
        "inbox" => 0,
        "flagged" => 1,
        "drafts" => 2,
        "sent" => 3,
        "archive" => 4,
        "all" => 5,
        "junk" => 6,
        "trash" => 7,
        _ => 10,
    }
}

fn guess_role(name: &str) -> &'static str {
    match name.to_lowercase().as_str() {
        "sent" | "sent items" | "sent mail" | "sent messages" | "posta inviata" | "inviata" | "inviati" | "elementi inviati" => "sent",
        "drafts" | "draft" | "bozze" => "drafts",
        "trash" | "deleted" | "deleted items" | "deleted messages" | "cestino" | "posta eliminata" | "elementi eliminati" => "trash",
        "junk" | "spam" | "junk e-mail" | "junk email" | "posta indesiderata" => "junk",
        "archive" | "archives" | "archivio" => "archive",
        _ => "",
    }
}

/// Decodifica i nomi cartella in UTF-7 modificato (RFC 3501 §5.1.3).
pub(crate) fn decode_mutf7(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        let Some(j) = after.find('-') else {
            out.push_str(&rest[i..]);
            return out;
        };
        let chunk = &after[..j];
        if chunk.is_empty() {
            out.push('&');
        } else {
            let b64 = chunk.replace(',', "/");
            let decoded = base64::engine::general_purpose::STANDARD_NO_PAD
                .decode(b64.trim_end_matches('='))
                .ok();
            match decoded {
                Some(bytes) => {
                    let units: Vec<u16> = bytes
                        .as_chunks::<2>().0.iter()
                        .map(|c| u16::from_be_bytes([c[0], c[1]]))
                        .collect();
                    out.push_str(&String::from_utf16_lossy(&units));
                }
                None => out.push_str(&rest[i..i + 2 + j]),
            }
        }
        rest = &after[j + 1..];
    }
    out.push_str(rest);
    out
}

// ---------- Messaggi ----------

fn addr_list(a: Option<&mail_parser::Address>) -> Vec<Addr> {
    a.map(|a| {
        a.iter()
            .map(|x| Addr {
                name: x.name().unwrap_or_default().trim_matches('"').to_string(),
                email: x.address().unwrap_or_default().to_string(),
            })
            .collect()
    })
    .unwrap_or_default()
}

fn clean_preview(s: &str) -> String {
    let filtered: String = s
        .chars()
        .filter(|c| !matches!(c, '\u{034F}' | '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{00AD}' | '\u{FEFF}' | '\u{2007}'))
        .collect();
    filtered.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Identificativi che legano un messaggio alla sua conversazione (In-Reply-To e References).
fn parent_ids(msg: &mail_parser::Message) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for v in [msg.in_reply_to(), msg.references()] {
        match v.as_text_list() {
            Some(list) => ids.extend(list.iter().map(|s| s.to_string())),
            None => ids.extend(v.as_text().map(str::to_string)),
        }
    }
    ids.dedup();
    ids
}

fn envelope_from(f: &Fetch) -> Option<Envelope> {
    let uid = f.uid?;
    let mut raw = f.header().unwrap_or_default().to_vec();
    if let Some(t) = f.text() {
        raw.extend_from_slice(t);
    }
    let msg = MessageParser::default().parse(&raw)?;
    let flags: Vec<Flag> = f.flags().collect();
    let has_attachments = msg
        .content_type()
        .map(|ct| {
            ct.ctype().eq_ignore_ascii_case("multipart")
                && ct.subtype().is_some_and(|s| s.eq_ignore_ascii_case("mixed"))
        })
        .unwrap_or(false);
    let date = msg
        .date()
        .map(|d| d.to_timestamp())
        .or_else(|| f.internal_date().map(|d| d.timestamp()))
        .unwrap_or(0);
    let (important, bulk) = importance_and_bulk(&msg);
    Some(Envelope {
        uid,
        subject: msg.subject().unwrap_or_default().trim().to_string(),
        from: addr_list(msg.from()).into_iter().next().unwrap_or(Addr {
            name: String::new(),
            email: String::new(),
        }),
        to: addr_list(msg.to()),
        date,
        preview: clean_preview(&msg.body_preview(220).unwrap_or_default()),
        seen: flags.iter().any(|f| matches!(f, Flag::Seen)),
        flagged: flags.iter().any(|f| matches!(f, Flag::Flagged)),
        answered: flags.iter().any(|f| matches!(f, Flag::Answered)),
        has_attachments,
        size: f.size.unwrap_or(0),
        message_id: msg.message_id().unwrap_or_default().to_string(),
        parents: parent_ids(&msg),
        important,
        bulk,
    })
}

/// Priorità alta e posta di massa, dalle intestazioni.
fn importance_and_bulk(msg: &mail_parser::Message) -> (bool, bool) {
    let h = |name: &'static str| msg.header_raw(name).map(|v| v.trim().to_ascii_lowercase());
    let important = h("Importance").is_some_and(|v| v == "high")
        || h("X-Priority").is_some_and(|v| v.starts_with('1') || v.starts_with('2'))
        || h("Priority").is_some_and(|v| v == "urgent");
    let bulk = h("List-Id").is_some()
        || h("List-Unsubscribe").is_some()
        || h("Precedence").is_some_and(|v| matches!(v.as_str(), "bulk" | "list" | "junk"))
        || h("Auto-Submitted").is_some_and(|v| v != "no");
    (important, bulk)
}

/// Messaggi di un'altra cartella (di solito Inviata) che appartengono alla stessa conversazione:
/// hanno uno degli identificativi come Message-ID, In-Reply-To o References.
pub async fn related(s: &mut ImapSession, folder: &str, ids: &[String]) -> Result<Vec<Envelope>> {
    let ids: Vec<&String> = ids
        .iter()
        .filter(|i| !i.is_empty() && !i.contains(['"', '\\', '\r', '\n']))
        .take(8)
        .collect();
    let one = |id: &str| format!("OR OR HEADER Message-ID \"{id}\" HEADER In-Reply-To \"{id}\" HEADER References \"{id}\"");
    let Some(criteria) = ids.iter().map(|i| one(i)).reduce(|a, b| format!("OR {a} {b}")) else {
        return Ok(vec![]);
    };
    s.examine(folder).await?;
    let mut uids: Vec<u32> = s.uid_search(criteria).await?.into_iter().collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    uids.truncate(30);
    if uids.is_empty() {
        return Ok(vec![]);
    }
    let fetches: Vec<Fetch> = s.uid_fetch(uid_set(&uids), LIST_ITEMS).await?.try_collect().await?;
    Ok(fetches.iter().filter_map(envelope_from).collect())
}

pub struct Page {
    pub messages: Vec<Envelope>,
    pub total: u32,
    pub uid_validity: u32,
}

/// Una pagina della cartella. Dei messaggi già in `known` (la cache, valida se ha la stessa
/// UIDVALIDITY) si chiedono solo i flag e si scaricano solo i nuovi: su Exchange intestazioni e
/// anteprima di 50 messaggi costano 1,3-2,5 secondi, i soli flag 0,2.
pub async fn list(s: &mut ImapSession, folder: &str, page: u32, size: u32, known: &[Envelope], known_validity: u32) -> Result<Page> {
    let mb = s.select(folder).await?;
    let total = mb.exists;
    let uid_validity = mb.uid_validity.unwrap_or(0);
    let end = total.saturating_sub(page * size);
    if end == 0 {
        return Ok(Page { messages: vec![], total, uid_validity });
    }
    let range = format!("{}:{end}", end.saturating_sub(size - 1).max(1));
    let mut messages = Vec::new();
    let mut missing = Vec::new();
    if known.is_empty() || uid_validity == 0 || known_validity != uid_validity {
        let fetches: Vec<Fetch> = s.fetch(range, LIST_ITEMS).await?.try_collect().await?;
        messages.extend(fetches.iter().filter_map(envelope_from));
    } else {
        let known: HashMap<u32, &Envelope> = known.iter().map(|m| (m.uid, m)).collect();
        let flags: Vec<Fetch> = s.fetch(range, "(UID FLAGS)").await?.try_collect().await?;
        for f in &flags {
            let Some(uid) = f.uid else { continue };
            let Some(m) = known.get(&uid) else {
                missing.push(uid);
                continue;
            };
            let flags: Vec<Flag> = f.flags().collect();
            messages.push(Envelope {
                seen: flags.iter().any(|f| matches!(f, Flag::Seen)),
                flagged: flags.iter().any(|f| matches!(f, Flag::Flagged)),
                answered: flags.iter().any(|f| matches!(f, Flag::Answered)),
                ..(*m).clone()
            });
        }
    }
    if !missing.is_empty() {
        let fetches: Vec<Fetch> = s.uid_fetch(uid_ranges(&missing), LIST_ITEMS).await?.try_collect().await?;
        messages.extend(fetches.iter().filter_map(envelope_from));
    }
    messages.sort_by_key(|m| std::cmp::Reverse(m.uid));
    Ok(Page { messages, total, uid_validity })
}

/// IDLE sulla Posta in arrivo finché la connessione regge: `changed` a ogni novità dal server
/// (nuovi messaggi, cancellazioni, flag cambiati da un altro dispositivo).
/// Termina con Ok solo se il server non supporta IDLE.
pub async fn watch_inbox(acc: &Account, changed: impl Fn()) -> Result<()> {
    let cred = credential(acc).await?;
    let mut s = connect(acc, &cred).await?;
    if !s.capabilities().await?.has_str("IDLE") {
        return Ok(());
    }
    s.examine("INBOX").await?;
    loop {
        let mut idle = s.idle();
        idle.init().await?;
        let res = {
            // Rinnovato ogni 9 minuti: router e firewall chiudono le connessioni ferme da troppo.
            // `_stop` va tenuto in vita: lasciarlo cadere interrompe l'attesa
            let (wait, _stop) = idle.wait_with_timeout(Duration::from_secs(9 * 60));
            wait.await?
        };
        if matches!(res, async_imap::extensions::idle::IdleResponse::NewData(_)) {
            changed();
        }
        s = timeout(Duration::from_secs(15), idle.done())
            .await
            .map_err(|_| AppError::msg("IDLE: il server non risponde"))??;
    }
}

pub async fn search(s: &mut ImapSession, acc: &Account, folder: &str, query: &str) -> Result<Vec<Envelope>> {
    let q = escape(query);
    let criteria = if acc.imap_host.contains("gmail") {
        format!("X-GM-RAW \"{q}\"")
    } else if q.is_ascii() {
        format!("TEXT \"{q}\"")
    } else {
        format!("CHARSET UTF-8 TEXT \"{q}\"")
    };
    find(s, folder, &criteria, 50).await
}

/// Filtri della lista (non letti, contrassegnati, con allegati, a me) cercati su tutta la cartella.
pub async fn filter(s: &mut ImapSession, acc: &Account, folder: &str, filter: &str) -> Result<Vec<Envelope>> {
    let criteria = match filter {
        "unread" => "UNSEEN".to_string(),
        "flagged" => "FLAGGED".to_string(),
        "attachments" => "HEADER Content-Type \"multipart/mixed\"".to_string(),
        "tome" => format!("TO \"{}\"", escape(&acc.email)),
        _ => return Err(AppError::msg("Filtro sconosciuto")),
    };
    find(s, folder, &criteria, 100).await
}

fn escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

/// I `limit` messaggi più recenti della cartella che corrispondono ai criteri IMAP.
async fn find(s: &mut ImapSession, folder: &str, criteria: &str, limit: usize) -> Result<Vec<Envelope>> {
    s.examine(folder).await?;
    let mut uids: Vec<u32> = s.uid_search(criteria).await?.into_iter().collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    uids.truncate(limit);
    if uids.is_empty() {
        return Ok(vec![]);
    }
    let fetches: Vec<Fetch> = s.uid_fetch(uid_set(&uids), LIST_ITEMS).await?.try_collect().await?;
    let mut messages: Vec<Envelope> = fetches.iter().filter_map(envelope_from).collect();
    messages.sort_by_key(|m| std::cmp::Reverse(m.date));
    Ok(messages)
}

/// UID del messaggio con questo Message-ID nella cartella (il più recente, se ce n'è più d'uno).
pub async fn find_uid(s: &mut ImapSession, folder: &str, message_id: &str) -> Result<Option<u32>> {
    if message_id.is_empty() || message_id.contains(['"', '\\', '\r', '\n']) {
        return Err(AppError::msg("Message-ID non valido"));
    }
    s.examine(folder).await?;
    Ok(s.uid_search(format!("HEADER Message-ID \"{message_id}\"")).await?.into_iter().max())
}

pub struct Raw {
    pub bytes: Vec<u8>,
    seen: bool,
    flagged: bool,
}

/// Scarica il messaggio senza toccarne i flag (BODY.PEEK).
pub async fn fetch_raw(s: &mut ImapSession, folder: &str, uid: u32) -> Result<Raw> {
    s.select(folder).await?;
    let fetches: Vec<Fetch> = s
        .uid_fetch(uid.to_string(), "(UID FLAGS BODY.PEEK[])")
        .await?
        .try_collect()
        .await?;
    let f = fetches
        .iter()
        .find(|f| f.uid == Some(uid) && f.body().is_some())
        .ok_or_else(|| AppError::msg("Messaggio non più disponibile sul server"))?;
    let seen = f.flags().any(|f| matches!(f, Flag::Seen));
    let flagged = f.flags().any(|f| matches!(f, Flag::Flagged));
    let bytes = f.body().unwrap_or_default().to_vec();
    Ok(Raw { bytes, seen, flagged })
}

pub async fn message(s: &mut ImapSession, folder: &str, uid: u32) -> Result<FullMessage> {
    let Raw { bytes: raw, seen, flagged } = fetch_raw(s, folder, uid).await?;
    // Segna come letto in modo esplicito: non tutti i server (Exchange in primis)
    // applicano il \Seen implicito di BODY[], e al riavvio la mail tornerebbe non letta
    if !seen {
        let _: Vec<Fetch> = s
            .uid_store(uid.to_string(), "+FLAGS.SILENT (\\Seen)")
            .await?
            .try_collect()
            .await?;
    }
    let mut msg = parse_full(&raw, uid)?;
    msg.flagged = flagged;
    Ok(msg)
}

/// Messaggio completo da byte già scaricati (dal server o dalla copia su disco).
/// `flagged` resta falso: lo sa la lista, non il messaggio.
pub fn parse_full(raw: &[u8], uid: u32) -> Result<FullMessage> {
    let msg = MessageParser::default()
        .parse(raw)
        .ok_or_else(|| AppError::msg("Impossibile leggere il messaggio"))?;

    let has_real_html = msg.html_bodies().any(|p| matches!(p.body, PartType::Html(_)));
    let mut html = if has_real_html { msg.body_html(0).map(|h| h.into_owned()) } else { None };
    let text = msg.body_text(0).map(|t| t.into_owned());

    let mut attachments = Vec::new();
    for (index, part) in msg.attachments().enumerate() {
        let mime = part
            .content_type()
            .map(|ct| format!("{}/{}", ct.ctype(), ct.subtype().unwrap_or("octet-stream")))
            .unwrap_or_else(|| "application/octet-stream".into());
        let mut inline = false;
        // Immagini incorporate: cid: → data URI, così l'HTML è autosufficiente
        if let (Some(cid), Some(h)) = (part.content_id(), html.as_mut()) {
            let cid = cid.trim_matches(|c| c == '<' || c == '>');
            let needle = format!("cid:{cid}");
            if h.contains(&needle) {
                let data = base64::engine::general_purpose::STANDARD.encode(part.contents());
                *h = h.replace(&needle, &format!("data:{mime};base64,{data}"));
                inline = true;
            }
        }
        attachments.push(Attachment {
            index,
            name: part
                .attachment_name()
                .map(str::to_string)
                .unwrap_or_else(|| format!("allegato-{}", index + 1)),
            mime,
            size: part.contents().len(),
            inline,
        });
    }

    let mut references: Vec<String> = match msg.references().as_text_list() {
        Some(list) => list.iter().map(|s| s.to_string()).collect(),
        None => msg.references().as_text().map(|s| vec![s.to_string()]).unwrap_or_default(),
    };
    if let Some(id) = msg.message_id() {
        references.push(id.to_string());
    }

    Ok(FullMessage {
        uid,
        subject: msg.subject().unwrap_or_default().trim().to_string(),
        from: addr_list(msg.from()).into_iter().next().unwrap_or(Addr {
            name: String::new(),
            email: String::new(),
        }),
        to: addr_list(msg.to()),
        cc: addr_list(msg.cc()),
        reply_to: addr_list(msg.reply_to()),
        date: msg.date().map(|d| d.to_timestamp()).unwrap_or(0),
        flagged: false,
        html,
        text,
        attachments,
        message_id: msg.message_id().map(str::to_string),
        references,
        list_unsubscribe: msg
            .list_unsubscribe()
            .as_text_list()
            .and_then(|l| l.first().map(|s| s.to_string()))
            .or_else(|| msg.list_unsubscribe().as_text().map(str::to_string)),
    })
}

pub fn attachment(raw: &[u8], index: usize) -> Result<(String, Vec<u8>)> {
    let msg = MessageParser::default()
        .parse(raw)
        .ok_or_else(|| AppError::msg("Impossibile leggere il messaggio"))?;
    let part = msg
        .attachments()
        .nth(index)
        .ok_or_else(|| AppError::msg("Allegato non trovato"))?;
    let name = part
        .attachment_name()
        .map(str::to_string)
        .unwrap_or_else(|| format!("allegato-{}", index + 1));
    Ok((name, part.contents().to_vec()))
}

/// Tutti gli allegati veri (non le immagini incorporate) per l'inoltro.
pub fn all_attachments(raw: &[u8]) -> Result<Vec<crate::smtp::OutgoingAttachment>> {
    let msg = MessageParser::default()
        .parse(raw)
        .ok_or_else(|| AppError::msg("Impossibile leggere il messaggio da inoltrare"))?;
    Ok(msg
        .attachments()
        .enumerate()
        .filter(|(_, p)| p.content_id().is_none() || p.attachment_name().is_some())
        .map(|(i, p)| crate::smtp::OutgoingAttachment {
            name: p.attachment_name().map(str::to_string).unwrap_or_else(|| format!("allegato-{}", i + 1)),
            mime: p
                .content_type()
                .map(|ct| format!("{}/{}", ct.ctype(), ct.subtype().unwrap_or("octet-stream")))
                .unwrap_or_else(|| "application/octet-stream".into()),
            data: base64::engine::general_purpose::STANDARD.encode(p.contents()),
        })
        .collect())
}

/// UIDVALIDITY della cartella: se cambia, gli UID salvati non indicano più gli stessi messaggi.
pub async fn uid_validity(s: &mut ImapSession, folder: &str) -> Result<u32> {
    Ok(s.examine(folder).await?.uid_validity.unwrap_or(0))
}

/// Messaggi completi in un solo comando sulla cartella appena aperta con `uid_validity`:
/// ognuno va a `save` appena arriva, così in memoria ce n'è uno alla volta.
pub async fn bodies(s: &mut ImapSession, uids: &[u32], mut save: impl FnMut(u32, &[u8])) -> Result<()> {
    let mut stream = s.uid_fetch(uid_set(uids), "(UID BODY.PEEK[])").await?;
    while let Some(f) = stream.try_next().await? {
        if let (Some(uid), Some(raw)) = (f.uid, f.body()) {
            save(uid, raw);
        }
    }
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxCheck {
    pub unseen: u32,
    pub last_uid: u32,
    /// Messaggi non letti arrivati dopo `after_uid`
    pub new: Vec<Envelope>,
}

/// STATUS fresco: sulla cartella selezionata Exchange restituisce valori vecchi, quindi prima si
/// chiude la selezione. SEARCH UNSEEN sarebbe esatto ma su Exchange impiega 4–7 secondi.
async fn fresh_status(s: &mut ImapSession, folder: &str, items: &str) -> Result<async_imap::types::Mailbox> {
    // Se non c'è niente di selezionato il server risponde BAD: va bene così
    let _ = s.run_command_and_check_ok("UNSELECT").await;
    Ok(s.status(folder, items).await?)
}

pub async fn unseen_count(s: &mut ImapSession, folder: &str) -> Result<u32> {
    Ok(fresh_status(s, folder, "(UNSEEN)").await?.unseen.unwrap_or(0))
}

/// Controllo leggero della posta in arrivo: non letti e, solo se serve, i nuovi messaggi.
pub async fn inbox_check(s: &mut ImapSession, after_uid: Option<u32>) -> Result<InboxCheck> {
    let mb = fresh_status(s, "INBOX", "(UIDNEXT UNSEEN)").await?;
    let last_uid = mb.uid_next.unwrap_or(1).saturating_sub(1);
    let unseen = mb.unseen.unwrap_or(0);
    let mut new = Vec::new();
    if let Some(after) = after_uid.filter(|a| *a < last_uid) {
        s.examine("INBOX").await?;
        let fetches: Vec<Fetch> = s
            .uid_fetch(format!("{}:*", after + 1), LIST_ITEMS)
            .await?
            .try_collect()
            .await?;
        new = fetches
            .iter()
            .filter_map(envelope_from)
            .filter(|e| e.uid > after && !e.seen)
            .collect();
        new.sort_by_key(|m| std::cmp::Reverse(m.uid));
    }
    Ok(InboxCheck { unseen, last_uid, new })
}

/// UID in forma compatta ("1:40,52"): con migliaia di UID il comando resta corto.
fn uid_ranges(uids: &[u32]) -> String {
    let mut sorted = uids.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < sorted.len() {
        let start = sorted[i];
        while i + 1 < sorted.len() && sorted[i + 1] == sorted[i] + 1 {
            i += 1;
        }
        out.push(if sorted[i] == start { start.to_string() } else { format!("{start}:{}", sorted[i]) });
        i += 1;
    }
    out.join(",")
}

/// Messaggi della cartella con questi Message-ID (trovati da Graph). Si cerca solo per data,
/// veloce anche su Exchange, e i Message-ID si confrontano qui invece che sul server.
pub async fn by_message_ids(s: &mut ImapSession, folder: &str, hits: &[crate::graph_search::Hit]) -> Result<Vec<Envelope>> {
    if hits.is_empty() {
        return Ok(vec![]);
    }
    // Finestre di 3 giorni attorno a ogni data (fusi orari diversi tra Graph e IMAP), unite se si toccano
    let mut days: Vec<chrono::NaiveDate> = hits.iter().map(|h| h.day).collect();
    days.sort_unstable();
    days.dedup();
    let mut windows: Vec<(chrono::NaiveDate, chrono::NaiveDate)> = Vec::new();
    for d in days {
        let from = d.checked_sub_days(chrono::Days::new(1)).unwrap_or(d);
        let to = d.checked_add_days(chrono::Days::new(2)).unwrap_or(d);
        match windows.last_mut() {
            Some(w) if from <= w.1 => w.1 = w.1.max(to),
            _ => windows.push((from, to)),
        }
    }
    let imap_date = |d: chrono::NaiveDate| d.format("%-d-%b-%Y").to_string();
    let criteria = windows
        .iter()
        .map(|(a, b)| format!("(SINCE {} BEFORE {})", imap_date(*a), imap_date(*b)))
        .reduce(|x, y| format!("OR {x} {y}"))
        .unwrap_or_default();
    s.examine(folder).await?;
    let mut uids: Vec<u32> = s.uid_search(criteria).await?.into_iter().collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    // shortcut: oltre 5000 messaggi nei giorni dei risultati i più vecchi non si riconoscono; alzare se capita
    uids.truncate(5000);
    if uids.is_empty() {
        return Ok(vec![]);
    }
    let wanted: std::collections::HashSet<&str> = hits.iter().map(|h| h.message_id.as_str()).collect();
    let heads: Vec<Fetch> = s
        .uid_fetch(uid_ranges(&uids), "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])")
        .await?
        .try_collect()
        .await?;
    let found: Vec<u32> = heads
        .iter()
        .filter_map(|f| {
            let msg = MessageParser::default().parse(f.header()?)?;
            wanted.contains(msg.message_id()?).then_some(f.uid?)
        })
        .collect();
    if found.is_empty() {
        return Ok(vec![]);
    }
    let fetches: Vec<Fetch> = s.uid_fetch(uid_ranges(&found), LIST_ITEMS).await?.try_collect().await?;
    let mut messages: Vec<Envelope> = fetches.iter().filter_map(envelope_from).collect();
    messages.sort_by_key(|m| std::cmp::Reverse(m.date));
    Ok(messages)
}

fn uid_set(uids: &[u32]) -> String {
    uids.iter().map(u32::to_string).collect::<Vec<_>>().join(",")
}

pub async fn set_flag(s: &mut ImapSession, folder: &str, uids: &[u32], flag: &str, value: bool) -> Result<()> {
    let imap_flag = match flag {
        "seen" => "\\Seen",
        "flagged" => "\\Flagged",
        "answered" => "\\Answered",
        _ => return Err(AppError::msg("Flag sconosciuto")),
    };
    s.select(folder).await?;
    let op = if value { "+FLAGS.SILENT" } else { "-FLAGS.SILENT" };
    let _: Vec<Fetch> = s
        .uid_store(uid_set(uids), format!("{op} ({imap_flag})"))
        .await?
        .try_collect()
        .await?;
    Ok(())
}

pub async fn move_to(s: &mut ImapSession, folder: &str, uids: &[u32], dest: &str) -> Result<()> {
    s.select(folder).await?;
    let set = uid_set(uids);
    if s.uid_mv(&set, dest).await.is_err() {
        // Server senza estensione MOVE: copia + cancella
        s.uid_copy(&set, dest).await?;
        expunge(s, &set).await?;
    }
    Ok(())
}

/// Segna come letti tutti i messaggi della cartella.
pub async fn mark_all_seen(s: &mut ImapSession, folder: &str) -> Result<()> {
    if s.select(folder).await?.exists == 0 {
        return Ok(());
    }
    let _: Vec<Fetch> = s.uid_store("1:*", "+FLAGS.SILENT (\\Seen)").await?.try_collect().await?;
    Ok(())
}

/// Sposta in `dest` tutti i messaggi della cartella inviati da `sender`; restituisce i loro UID.
pub async fn sweep(s: &mut ImapSession, folder: &str, sender: &str, dest: &str) -> Result<Vec<u32>> {
    if sender.trim().is_empty() || sender.contains(['"', '\\', '\r', '\n']) {
        return Err(AppError::msg("Mittente non valido"));
    }
    s.select(folder).await?;
    let uids: Vec<u32> = s.uid_search(format!("FROM \"{sender}\"")).await?.into_iter().collect();
    // A blocchi: righe di comando troppo lunghe vengono rifiutate da alcuni server
    for chunk in uids.chunks(500) {
        move_to(s, folder, chunk, dest).await?;
    }
    Ok(uids)
}

/// Cartella di primo livello con questo nome: la crea se manca e ne restituisce il percorso.
// shortcut: si crea alla radice; i server che vogliono il prefisso "INBOX." (alcuni Dovecot) rifiutano, usare NAMESPACE se capita
pub async fn ensure_folder(s: &mut ImapSession, name: &str) -> Result<String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_')) {
        return Err(AppError::msg("Nome cartella non valido"));
    }
    let top: Vec<_> = s.list(Some(""), Some("%")).await?.try_collect().await?;
    if let Some(f) = top.iter().find(|f| f.name().eq_ignore_ascii_case(name)) {
        return Ok(f.name().to_string());
    }
    s.create(name).await?;
    let _ = s.subscribe(name).await;
    Ok(name.to_string())
}

pub async fn delete_forever(s: &mut ImapSession, folder: &str, uids: &[u32]) -> Result<()> {
    s.select(folder).await?;
    expunge(s, &uid_set(uids)).await
}

async fn expunge(s: &mut ImapSession, set: &str) -> Result<()> {
    let _: Vec<Fetch> = s
        .uid_store(set, "+FLAGS.SILENT (\\Deleted)")
        .await?
        .try_collect()
        .await?;
    // UID EXPUNGE tocca solo questi messaggi; EXPUNGE classico solo se il server non lo supporta
    let targeted: Result<Vec<_>> = async { Ok(s.uid_expunge(set).await?.try_collect().await?) }.await;
    if targeted.is_err() {
        let _: Vec<_> = s.expunge().await?.try_collect().await?;
    }
    Ok(())
}

pub async fn append(s: &mut ImapSession, folder: &str, raw: &[u8]) -> Result<()> {
    s.append(folder, Some("(\\Seen)"), None, raw).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{decode_mutf7, login_hint};
    use crate::store::Account;

    #[test]
    fn readable_login_errors() {
        let mut acc: Account = serde_json::from_value(serde_json::json!({
            "id": "x", "name": "", "email": "a@gmail.com", "username": "a@gmail.com",
            "imapHost": "imap.gmail.com", "imapPort": 993, "smtpHost": "smtp.gmail.com",
            "smtpPort": 465, "smtpSecurity": "ssl"
        }))
        .unwrap();
        let raw = r#"no response: code: Some(Alert), info: Some("Application-specific password required: https://support.google.com/accounts/answer/185833 (Failure)")"#;
        assert!(login_hint(&acc, raw).contains("password per le app"));
        acc.imap_host = "mail.esempio.it".into();
        assert_eq!(login_hint(&acc, r#"no response: code: None, info: Some("Login failed")"#), "Accesso rifiutato: Login failed");
    }

    #[test]
    fn uid_ranges_are_compact() {
        assert_eq!(super::uid_ranges(&[9, 3, 4, 5, 7, 8, 12]), "3:5,7:9,12");
        assert_eq!(super::uid_ranges(&[1]), "1");
    }

    #[test]
    fn thread_ids_from_headers() {
        let raw = b"Message-ID: <c@x>\r\nIn-Reply-To: <b@x>\r\nReferences: <a@x> <b@x>\r\nSubject: Re: Prova\r\n\r\nciao";
        let msg = mail_parser::MessageParser::default().parse(&raw[..]).unwrap();
        assert_eq!(msg.message_id(), Some("c@x"));
        let ids = super::parent_ids(&msg);
        assert!(ids.contains(&"a@x".to_string()) && ids.contains(&"b@x".to_string()));
    }

    #[test]
    fn importance_and_bulk_from_headers() {
        let parse = |raw: &'static str| {
            let msg = mail_parser::MessageParser::default().parse(raw.as_bytes()).unwrap();
            super::importance_and_bulk(&msg)
        };
        assert_eq!(parse("Subject: a\r\n\r\nx"), (false, false));
        assert_eq!(parse("Importance: High\r\nSubject: a\r\n\r\nx"), (true, false));
        assert_eq!(parse("X-Priority: 1 (Highest)\r\n\r\nx"), (true, false));
        assert_eq!(parse("X-Priority: 3 (Normal)\r\n\r\nx"), (false, false));
        assert_eq!(parse("List-Unsubscribe: <https://x.it/u>\r\n\r\nx"), (false, true));
        assert_eq!(parse("Precedence: bulk\r\n\r\nx"), (false, true));
        assert_eq!(parse("Auto-Submitted: no\r\n\r\nx"), (false, false));
        assert_eq!(parse("Auto-Submitted: auto-generated\r\n\r\nx"), (false, true));
    }

    #[test]
    fn mutf7() {
        assert_eq!(decode_mutf7("INBOX"), "INBOX");
        assert_eq!(decode_mutf7("&AOk-l&AOk-ments"), "éléments");
        assert_eq!(decode_mutf7("A&-B"), "A&B");
    }
}
