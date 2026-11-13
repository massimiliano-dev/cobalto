import {
  api,
  errorText,
  type Account,
  type Envelope,
  type Folder,
  type FolderRole,
  type FullMessage,
  type OutgoingAttachment,
  type SettingsState,
} from "./api";
import { openPath, revealItemInDir } from "@tauri-apps/plugin-opener";
import { notify } from "./sounds";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { formatAddr, fullDate, textToHtml, escapeHtml, displayName } from "./format";
import { sanitizeSignature, signatureHtml, signatureText } from "./signature";
import { providerLabel } from "./ai";
import { learn, parseAddress } from "./contacts";
import { cal } from "./calendar.svelte";
import { buildThreads, matchLocal, type Thread } from "./threads";

export interface Toast {
  id: number;
  text: string;
  kind: "info" | "error";
  action?: { label: string; run: () => void };
}

export interface ComposeState {
  key: number;
  /** Account da cui si invia (anche una casella condivisa) */
  accountId: string;
  mode: "new" | "reply" | "replyAll" | "forward";
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  /** Testo semplice (per l'AI e la parte text/plain) */
  body: string;
  /** Testo formattato dall'editor: colori, evidenziatore, caratteri */
  bodyHtml: string;
  quoted: { header: string; html: string; text: string } | null;
  inReplyTo: string | null;
  references: string[];
  attachments: OutgoingAttachment[];
  source: FullMessage | null;
  /** Inoltro: account, cartella e UID del messaggio originale, per riallegarne i file */
  forwardOf: { folder: string; uid: number; accountId: string } | null;
  sending: boolean;
  /** Se presente, il composer genera subito una risposta con l'AI */
  aiIntent: string | null;
}

const LAST_KEY = "cobalto:last";
const THREADED_KEY = "cobalto:threaded";

function readThreaded(): boolean {
  try {
    return localStorage.getItem(THREADED_KEY) !== "0";
  } catch {
    return true;
  }
}

class MailState {
  ready = $state(false);
  accounts = $state<Account[]>([]);
  accountId = $state<string | null>(null);
  folders = $state<Record<string, Folder[]>>({});
  folder = $state("INBOX");

  messages = $state<Envelope[]>([]);
  total = $state(0);
  hasMore = $state(false);
  page = $state(0);
  listLoading = $state(false);
  syncing = $state(false);

  query = $state("");
  searching = $state(false);
  searchResults = $state<Envelope[] | null>(null);

  selectedUid = $state<number | null>(null);
  message = $state<FullMessage | null>(null);
  messageLoading = $state(false);
  messageError = $state<string | null>(null);

  compose = $state<ComposeState | null>(null);
  settings = $state<SettingsState | null>(null);

  showSetup = $state(false);
  editAccount = $state<Account | null>(null);
  showSettings = $state(false);
  showPalette = $state(false);
  showAssistant = $state(false);
  view = $state<"mail" | "calendar">("mail");

  toasts = $state<Toast[]>([]);

  aiLabel = $derived(providerLabel(this.settings?.settings));
  aiReady = $derived.by(() => {
    const st = this.settings;
    if (!st) return false;
    if (st.settings.aiProvider === "local") return true;
    return st.settings.aiProvider === "openai" ? st.hasOpenaiKey : st.hasAnthropicKey;
  });
  account = $derived(this.accounts.find((a) => a.id === this.accountId) ?? null);
  currentFolders = $derived(this.accountId ? (this.folders[this.accountId] ?? []) : []);
  currentFolder = $derived(this.currentFolders.find((f) => f.path === this.folder) ?? null);
  visible = $derived(this.searchResults ?? this.messages);
  /** Lista per conversazioni (si può spegnere dalle impostazioni) */
  threaded = $state(readThreaded());
  /** Righe della lista: conversazioni, oppure un messaggio per riga */
  rows = $derived<Thread[]>(
    this.threaded
      ? buildThreads(this.visible)
      : this.visible.map((m) => ({ id: m.uid, messages: [m], latest: m, unread: m.seen ? 0 : 1, flagged: m.flagged, hasAttachments: m.hasAttachments })),
  );
  selectedThread = $derived(this.rows.find((t) => t.messages.some((m) => m.uid === this.selectedUid)) ?? null);

  /** UID appena arrivati o ripristinati: solo loro entrano in lista con l'animazione */
  fresh = new Set<number>();
  private lastUid: Record<string, number> = {};
  private unseenByAccount = $state<Record<string, number>>({});
  private checking = false;
  private loadToken = 0;
  private messageToken = 0;
  private toastId = 0;
  private pending = new Map<number, ReturnType<typeof setTimeout>>();

  /**
   * Modifiche fatte da qui negli ultimi minuti (letto/non letto, spostato, eliminato).
   * Exchange (Microsoft 365) mostra un cambio fatto su una connessione IMAP alle altre solo
   * dopo un po': conteggi e liste che arrivano dalla connessione di sincronizzazione possono
   * essere di prima e non devono rimettere il badge o il grassetto a com'erano.
   */
  private recent = new Map<string, { at: number; seen?: boolean; removed?: boolean }>();
  private touchedFolders = new Map<string, number>();
  private static readonly FRESH_MS = 120_000;

  private touch(accountId: string, folder: string, uid: number, change: { seen?: boolean; removed?: boolean }) {
    const now = Date.now();
    for (const [k, v] of this.recent) if (now - v.at > MailState.FRESH_MS) this.recent.delete(k);
    const key = `${accountId}|${folder}|${uid}`;
    this.recent.set(key, { ...this.recent.get(key), ...change, at: now });
    this.touchedFolders.set(`${accountId}|${folder}`, now);
  }

  private recentlyTouched(accountId: string, folder: string): boolean {
    const at = this.touchedFolders.get(`${accountId}|${folder}`);
    return at !== undefined && Date.now() - at < MailState.FRESH_MS;
  }

  /** Riapplica le modifiche recenti a una lista arrivata dal server. */
  private overlay(accountId: string, folder: string, list: Envelope[]): Envelope[] {
    if (!this.recentlyTouched(accountId, folder)) return list;
    const now = Date.now();
    return list.filter((m) => {
      const r = this.recent.get(`${accountId}|${folder}|${m.uid}`);
      if (!r || now - r.at > MailState.FRESH_MS) return true;
      if (r.removed) return false;
      if (r.seen !== undefined) m.seen = r.seen;
      return true;
    });
  }

  // ---------- Avvio ----------

  async init() {
    try {
      const [accounts, settings] = await Promise.all([api.accounts(), api.settings()]);
      this.accounts = accounts;
      this.settings = settings;
      let last: { accountId?: string; folder?: string } = {};
      try {
        last = JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}");
      } catch {}
      const acc = accounts.find((a) => a.id === last.accountId) ?? accounts[0];
      if (acc) {
        this.accountId = acc.id;
        this.folder = last.accountId === acc.id && last.folder ? last.folder : "INBOX";
        this.loadFolder();
        this.loadFolders(acc.id);
      } else {
        this.showSetup = true;
      }
    } catch (e) {
      this.toast(errorText(e), "error");
    } finally {
      this.ready = true;
    }
    setInterval(() => this.backgroundSync(), 90_000);
    this.checkInboxes();
    setInterval(() => this.checkInboxes(), 60_000);
    // Prossime riunioni: avvisi e contesto dell'assistente anche senza aprire il calendario
    cal.start();
    // Tornando sull'app si ricontrolla subito: badge e notifiche non restano indietro
    window.addEventListener("focus", () => this.checkInboxes());
    // Link mailto: cliccati dentro un'email (li intercetta il backend)
    listen<string>("compose-to", (e) => {
      this.startCompose();
      if (this.compose) this.compose.to = decodeURIComponent(e.payload);
    });

    // Badge reattivo: i non letti della Posta in arrivo dell'account che stai guardando.
    // Cambia con l'account e scende nell'istante in cui leggi, archivi o elimini
    $effect.root(() => {
      $effect(() => {
        const n = this.accountId ? this.unreadFor(this.accountId) : 0;
        getCurrentWindow()
          .setBadgeCount(n > 0 ? n : undefined)
          .catch(() => {});
      });
    });
  }

  /** Non letti nella Posta in arrivo di un account (dato locale se disponibile, se no l'ultimo controllo). */
  unreadFor(accountId: string): number {
    const inbox = this.folders[accountId]?.find((f) => f.role === "inbox");
    return inbox?.unseen ?? this.unseenByAccount[accountId] ?? 0;
  }

  /** Nuova posta su tutti gli account: notifiche di sistema e numero sul Dock. */
  private async checkInboxes() {
    if (this.checking) return;
    this.checking = true;
    for (const acc of this.accounts) {
      try {
        const known = this.lastUid[acc.id];
        const res = await api.inboxCheck(acc.id, known ?? null);
        this.lastUid[acc.id] = res.lastUid;
        const inbox = this.folders[acc.id]?.find((f) => f.role === "inbox");
        const inboxPath = inbox?.path ?? "INBOX";
        if (this.recentlyTouched(acc.id, inboxPath)) {
          // conteggio forse di prima delle tue letture: si chiede alla connessione che le ha salvate
          this.syncUnseen(acc.id, inboxPath);
        } else {
          this.unseenByAccount[acc.id] = res.unseen;
          if (inbox) inbox.unseen = res.unseen;
        }
        if (known !== undefined && res.new.length) {
          await this.notify(acc, res.new);
          if (acc.id === this.accountId && this.currentFolder?.role === "inbox") this.backgroundSync();
        }
      } catch {
        // Rete assente o account da ricollegare: lo dirà la prossima azione esplicita
      }
    }
    this.checking = false;
  }

  private async notify(acc: Account, messages: Envelope[]) {
    if (document.hasFocus()) return;
    const many = this.accounts.length > 1 ? ` · ${acc.email}` : "";
    if (messages.length > 3) {
      await notify("mail", `${messages.length} nuovi messaggi${many}`, messages.slice(0, 3).map((m) => displayName(m.from)).join(", ") + "…");
      return;
    }
    // Un solo suono anche se arrivano più messaggi insieme
    for (const [i, m] of messages.entries()) {
      await notify("mail", displayName(m.from) + many, [m.subject, m.preview].filter(Boolean).join(" — ").slice(0, 180), i === 0 ? undefined : "none");
    }
  }


  private remember() {
    try {
      localStorage.setItem(LAST_KEY, JSON.stringify({ accountId: this.accountId, folder: this.folder }));
    } catch {}
  }

  async loadFolders(accountId: string) {
    try {
      const before = this.folders[accountId] ?? [];
      const next = await api.folders(accountId);
      // I conteggi appena arrivati possono essere di prima delle letture fatte nel frattempo:
      // per le cartelle toccate da poco resta il valore locale, poi si riallinea dalla connessione giusta
      for (const f of next) {
        if (!this.recentlyTouched(accountId, f.path)) continue;
        const old = before.find((x) => x.path === f.path);
        if (old) f.unseen = old.unseen;
        this.syncUnseen(accountId, f.path);
      }
      this.folders[accountId] = next;
      if (accountId === this.accountId) this.syncUnseen(accountId, this.folder);
    } catch (e) {
      this.toast(errorText(e), "error");
    }
  }

  private unseenTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Riallinea i non letti di una cartella con il server, dopo che letture e spostamenti
   * sono stati salvati. Più modifiche ravvicinate fanno una sola richiesta.
   */
  private syncUnseen(accountId: string | null = this.accountId, folder = this.folder) {
    if (!accountId) return;
    const key = `${accountId}:${folder}`;
    clearTimeout(this.unseenTimers.get(key));
    this.unseenTimers.set(
      key,
      setTimeout(async () => {
        this.unseenTimers.delete(key);
        try {
          const n = await api.folderUnseen(accountId, folder);
          const f = this.folders[accountId]?.find((x) => x.path === folder);
          if (f) f.unseen = n;
          if (f?.role === "inbox" || folder.toUpperCase() === "INBOX") this.unseenByAccount[accountId] = n;
        } catch {
          // Ci pensa il prossimo controllo periodico
        }
      }, 600),
    );
  }

  /** Rubrica imparata: nelle cartelle di invio contano i destinatari, altrove i mittenti. */
  private learnFrom(accountId: string, messages: Envelope[]) {
    const role = this.folders[accountId]?.find((f) => f.path === this.folder)?.role ?? "";
    const me = this.accounts.find((a) => a.id === accountId)?.email;
    for (const m of messages) {
      if (role === "sent") learn(accountId, m.to, 2, me, m.date * 1000);
      else if (role !== "junk" && role !== "trash") learn(accountId, [m.from], 0.5, me, m.date * 1000);
    }
  }

  folderByRole(role: FolderRole): Folder | undefined {
    return this.currentFolders.find((f) => f.role === role);
  }

  // ---------- Navigazione ----------

  selectAccount(id: string) {
    if (id === this.accountId) return;
    this.accountId = id;
    this.folder = "INBOX";
    this.clearSelection();
    this.clearSearch();
    this.loadFolder();
    if (!this.folders[id]) this.loadFolders(id);
  }

  selectFolder(path: string) {
    this.folder = path;
    this.clearSelection();
    this.clearSearch();
    this.loadFolder();
  }

  clearSelection() {
    this.selectedUid = null;
    this.message = null;
    this.messageError = null;
  }

  /** Mostra subito la cache locale, poi aggiorna dal server. */
  async loadFolder() {
    const accountId = this.accountId;
    if (!accountId) return;
    const folder = this.folder;
    const token = ++this.loadToken;
    this.fresh.clear();
    this.remember();
    this.page = 0;
    const cached = await api.cached(accountId, folder).catch(() => null);
    if (token !== this.loadToken) return;
    if (cached) {
      this.messages = this.overlay(accountId, folder, cached.messages);
      this.total = cached.total;
      this.hasMore = cached.hasMore;
    } else {
      this.messages = [];
      this.listLoading = true;
    }
    this.syncing = true;
    try {
      const page = await api.list(accountId, folder, 0);
      if (token !== this.loadToken) return;
      this.learnFrom(accountId, page.messages);
      this.messages = this.overlay(accountId, folder, page.messages);
      this.total = page.total;
      this.hasMore = page.hasMore;
    } catch (e) {
      if (token === this.loadToken) this.toast(errorText(e), "error");
    } finally {
      if (token === this.loadToken) {
        this.listLoading = false;
        this.syncing = false;
      }
    }
  }

  async loadMore() {
    if (!this.accountId || !this.hasMore || this.listLoading || this.searchResults) return;
    const token = this.loadToken;
    this.listLoading = true;
    try {
      const next = await api.list(this.accountId, this.folder, this.page + 1);
      if (token !== this.loadToken) return;
      const known = new Set(this.messages.map((m) => m.uid));
      this.messages = [...this.messages, ...this.overlay(this.accountId, this.folder, next.messages).filter((m) => !known.has(m.uid))];
      this.page += 1;
      this.hasMore = next.hasMore;
    } catch (e) {
      this.toast(errorText(e), "error");
    } finally {
      this.listLoading = false;
    }
  }

  async refresh() {
    if (this.accountId) this.loadFolders(this.accountId);
    await this.loadFolder();
  }

  private async backgroundSync() {
    if (!this.accountId || this.syncing || document.hidden || this.searchResults) return;
    const accountId = this.accountId;
    const folder = this.folder;
    const token = this.loadToken;
    try {
      const page = await api.list(accountId, folder, 0);
      if (token !== this.loadToken) return;
      page.messages = this.overlay(accountId, folder, page.messages);
      const top = new Map(page.messages.map((m) => [m.uid, m]));
      const known = new Set(this.messages.map((m) => m.uid));
      for (const m of page.messages) if (!known.has(m.uid)) this.fresh.add(m.uid);
      const older = this.messages.filter((m) => !top.has(m.uid) && m.uid < (page.messages.at(-1)?.uid ?? 0));
      this.messages = [...page.messages, ...older];
      this.total = page.total;
      this.loadFolders(accountId);
    } catch {
      // Silenzioso: riproveremo al prossimo giro
    }
  }

  // ---------- Ricerca ----------

  private searchToken = 0;

  /** Risultati istantanei dai messaggi già caricati, a ogni tasto. */
  searchLocal(q: string) {
    this.query = q;
    if (!q.trim()) return this.clearSearch();
    this.searchResults = matchLocal(this.messages, q);
  }

  /** Ricerca in tutta la cartella sul server; i risultati si uniscono a quelli locali. */
  async search(q: string) {
    this.searchLocal(q);
    if (!q.trim() || !this.accountId) return;
    const token = ++this.searchToken;
    const accountId = this.accountId;
    const folder = this.folder;
    this.searching = true;
    try {
      const remote = await api.search(accountId, folder, q.trim());
      if (token !== this.searchToken) return;
      const found = new Set(remote.map((m) => m.uid));
      const local = matchLocal(this.messages, q).filter((m) => !found.has(m.uid));
      this.searchResults = this.overlay(accountId, folder, [...remote, ...local].sort((a, b) => b.date - a.date));
    } catch (e) {
      if (token === this.searchToken) this.toast(errorText(e), "error");
    } finally {
      if (token === this.searchToken) this.searching = false;
    }
  }

  clearSearch() {
    this.searchToken++;
    this.query = "";
    this.searchResults = null;
    this.searching = false;
  }

  // ---------- Lettura ----------

  async open(uid: number) {
    if (!this.accountId) return;
    const accountId = this.accountId;
    const folder = this.folder;
    this.selectedUid = uid;
    const token = ++this.messageToken;
    this.messageLoading = true;
    this.messageError = null;
    const env = this.visible.find((m) => m.uid === uid);
    const wasUnseen = !!env && !env.seen;
    // Una conversazione aperta si considera letta tutta (come in Gmail)
    const others = this.targetUids(uid)
      .filter((u) => u !== uid)
      .map((u) => this.visible.find((m) => m.uid === u))
      .filter((m): m is Envelope => !!m && !m.seen);
    if (others.length) {
      for (const m of others) {
        m.seen = true;
        this.touch(accountId, folder, m.uid, { seen: true });
      }
      this.bumpUnseen(-others.length);
      api
        .flag(accountId, folder, others.map((m) => m.uid), "seen", true)
        .then(() => this.syncUnseen(accountId, folder))
        .catch(() => {});
    }
    if (env && wasUnseen) {
      env.seen = true;
      this.bumpUnseen(-1);
      this.touch(accountId, folder, uid, { seen: true });
    }
    try {
      const msg = await api.message(accountId, folder, uid);
      if (wasUnseen) this.syncUnseen(accountId, folder);
      learn(accountId, [msg.from, ...msg.cc, ...msg.replyTo], 1, this.account?.email, msg.date * 1000);
      if (token === this.messageToken) this.message = msg;
    } catch (e) {
      if (token === this.messageToken) {
        this.message = null;
        this.messageError = errorText(e);
      }
    } finally {
      if (token === this.messageToken) this.messageLoading = false;
    }
  }

  move(delta: number) {
    const rows = this.rows;
    if (!rows.length) return;
    const i = rows.findIndex((t) => t.messages.some((m) => m.uid === this.selectedUid));
    const next = i < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, i + delta));
    if (next !== i) this.open(rows[next].latest.uid);
  }

  /** I messaggi su cui agisce un comando: tutta la conversazione, se la lista è per conversazioni. */
  private targetUids(uid: number | null): number[] {
    if (uid == null) return [];
    const t = this.rows.find((r) => r.messages.some((m) => m.uid === uid));
    return t ? t.messages.map((m) => m.uid) : [uid];
  }

  setThreaded(on: boolean) {
    this.threaded = on;
    try {
      localStorage.setItem(THREADED_KEY, on ? "1" : "0");
    } catch {}
  }

  private bumpUnseen(delta: number) {
    const f = this.currentFolder;
    if (f) f.unseen = Math.max(0, f.unseen + delta);
    // Cartelle non ancora caricate (primo avvio): il badge scende comunque subito
    else if (this.accountId && this.folder.toUpperCase() === "INBOX") {
      this.unseenByAccount[this.accountId] = Math.max(0, (this.unseenByAccount[this.accountId] ?? 0) + delta);
    }
  }

  // ---------- Azioni ----------

  async toggleFlag(uid = this.selectedUid) {
    const env = this.visible.find((m) => m.uid === uid);
    if (!env || !this.accountId) return;
    env.flagged = !env.flagged;
    if (this.message?.uid === uid) this.message.flagged = env.flagged;
    try {
      await api.flag(this.accountId, this.folder, [env.uid], "flagged", env.flagged);
    } catch (e) {
      env.flagged = !env.flagged;
      this.toast(errorText(e), "error");
    }
  }

  async toggleSeen(uid = this.selectedUid) {
    const envs = this.targetUids(uid)
      .map((u) => this.visible.find((m) => m.uid === u))
      .filter((m): m is Envelope => !!m);
    if (!envs.length || !this.accountId) return;
    // Se c'è qualcosa da leggere si segna tutto letto; altrimenti solo l'ultimo torna da leggere
    const value = envs.some((e) => !e.seen);
    const changed = value ? envs.filter((e) => !e.seen) : [envs[envs.length - 1]];
    for (const e of changed) {
      e.seen = value;
      this.touch(this.accountId, this.folder, e.uid, { seen: value });
    }
    this.bumpUnseen(value ? -changed.length : changed.length);
    try {
      await api.flag(this.accountId, this.folder, changed.map((e) => e.uid), "seen", value);
      this.syncUnseen();
    } catch (e) {
      for (const c of changed) c.seen = !value;
      this.bumpUnseen(value ? changed.length : -changed.length);
      this.toast(errorText(e), "error");
    }
  }

  archive(uid = this.selectedUid) {
    const dest = this.folderByRole("archive") ?? this.folderByRole("all");
    if (!dest) return this.toast("Nessuna cartella Archivio su questo account", "error");
    if (this.folder === dest.path) return;
    this.removeWithUndo(this.targetUids(uid), "Archiviato", (acc, folder, uids) => api.move(acc, folder, uids, dest.path));
  }

  trash(uid = this.selectedUid) {
    const trash = this.folderByRole("trash");
    if (!trash || this.folder === trash.path) {
      this.removeWithUndo(this.targetUids(uid), "Eliminato definitivamente", (acc, folder, uids) => api.deleteForever(acc, folder, uids));
    } else {
      this.removeWithUndo(this.targetUids(uid), "Spostato nel cestino", (acc, folder, uids) => api.move(acc, folder, uids, trash.path));
    }
  }

  moveTo(path: string, uid = this.selectedUid) {
    const f = this.currentFolders.find((x) => x.path === path);
    this.removeWithUndo(this.targetUids(uid), `Spostato in ${f?.name ?? path}`, (acc, folder, uids) => api.move(acc, folder, uids, path));
  }

  /**
   * UI ottimistica: il messaggio sparisce subito, l'operazione sul server parte
   * dopo qualche secondo così "Annulla" non richiede un secondo viaggio sul server.
   */
  private removeWithUndo(
    uids: number[],
    label: string,
    op: (accountId: string, folder: string, uids: number[]) => Promise<void>,
  ) {
    if (!uids.length || !this.accountId) return;
    const accountId = this.accountId;
    const folder = this.folder;
    const list = this.searchResults ?? this.messages;
    const index = list.findIndex((m) => uids.includes(m.uid));
    if (index < 0) return;
    const removed = list.filter((m) => uids.includes(m.uid));
    for (const env of removed) list.splice(list.indexOf(env), 1);
    if (this.searchResults) this.messages = this.messages.filter((m) => !uids.includes(m.uid));
    const unseen = removed.filter((e) => !e.seen).length;
    if (unseen) this.bumpUnseen(-unseen);
    for (const u of uids) this.touch(accountId, folder, u, { removed: true });

    if (this.selectedUid != null && uids.includes(this.selectedUid)) {
      const next = list[index] ?? list[index - 1];
      if (next) this.open(next.uid);
      else this.clearSelection();
    }

    const timer = setTimeout(async () => {
      for (const u of uids) this.pending.delete(u);
      try {
        await op(accountId, folder, uids);
        if (unseen) this.syncUnseen(accountId, folder);
      } catch (e) {
        this.toast(errorText(e), "error");
        if (this.accountId === accountId && this.folder === folder) this.loadFolder();
      }
    }, 4500);
    for (const u of uids) this.pending.set(u, timer);

    const what = removed.length > 1 ? `${label} · ${removed.length} messaggi` : label;
    this.toast(what, "info", {
      label: "Annulla",
      run: () => {
        clearTimeout(timer);
        for (const u of uids) {
          this.pending.delete(u);
          this.touch(accountId, folder, u, { removed: false });
        }
        if (this.accountId !== accountId || this.folder !== folder) return;
        const target = this.searchResults ?? this.messages;
        for (const env of removed) this.fresh.add(env.uid);
        target.splice(Math.min(index, target.length), 0, ...removed);
        if (unseen) this.bumpUnseen(unseen);
        this.open(removed[removed.length - 1].uid);
      },
    });
  }

  async saveAttachment(index: number) {
    if (!this.accountId || !this.message) return;
    try {
      const path = await api.saveAttachment(this.accountId, this.folder, this.message.uid, index);
      this.toast(`Salvato in Download`, "info", {
        label: "Apri",
        run: () => openPath(path).catch(() => revealItemInDir(path)),
      });
    } catch (e) {
      this.toast(errorText(e), "error");
    }
  }

  // ---------- Scrittura ----------

  startCompose(mode: ComposeState["mode"] = "new", source: FullMessage | null = null, body = "") {
    const me = this.account?.email.toLowerCase() ?? "";
    let to = "";
    let cc = "";
    let subject = "";
    let quoted: ComposeState["quoted"] = null;
    if (source) {
      const replyTargets = source.replyTo.length ? source.replyTo : [source.from];
      if (mode === "reply") to = replyTargets.map(formatAddr).join(", ");
      if (mode === "replyAll") {
        to = replyTargets.map(formatAddr).join(", ");
        cc = [...source.to, ...source.cc]
          .filter((a) => a.email.toLowerCase() !== me && !replyTargets.some((r) => r.email === a.email))
          .map(formatAddr)
          .join(", ");
      }
      const base = source.subject.replace(/^((re|r|fw|fwd|i|inoltra)\s*:\s*)+/i, "");
      subject = mode === "forward" ? `I: ${base}` : `Re: ${base}`;
      const header =
        mode === "forward"
          ? `---------- Messaggio inoltrato ----------\nDa: ${formatAddr(source.from)}\nData: ${fullDate(source.date)}\nOggetto: ${source.subject}\nA: ${source.to.map(formatAddr).join(", ")}`
          : `Il ${fullDate(source.date)}, ${displayName(source.from)} ha scritto:`;
      quoted = {
        header,
        html: source.html ?? textToHtml(source.text ?? ""),
        text: source.text ?? "",
      };
    }
    this.compose = {
      key: Date.now(),
      mode,
      to,
      cc,
      bcc: "",
      subject,
      body,
      quoted,
      inReplyTo: mode === "forward" ? null : (source?.messageId ?? null),
      references: mode === "forward" ? [] : (source?.references ?? []),
      attachments: [],
      source,
      forwardOf: mode === "forward" && source && this.accountId ? { folder: this.folder, uid: source.uid, accountId: this.accountId } : null,
      sending: false,
      aiIntent: null,
      bodyHtml: "",
      accountId: this.accountId ?? this.accounts[0]?.id ?? "",
    };
  }

  async send() {
    const c = this.compose;
    const acc = this.accounts.find((a) => a.id === c?.accountId) ?? this.account;
    if (!c || !acc) return;
    const split = (s: string) =>
      s
        .split(/[,;]\s*(?=(?:[^"]*"[^"]*")*[^"]*$)/)
        .map((x) => x.trim())
        .filter(Boolean);
    const to = split(c.to);
    if (!to.length) return this.toast("Aggiungi almeno un destinatario", "error");

    const sigText = signatureText(acc.signature);
    const sigHtml = signatureHtml(acc.signature);
    const text =
      c.body.trimEnd() +
      // Qui il backend inserisce gli eventuali link OneDrive (o toglie il segnaposto)
      "\n\n{{cobalto-links}}" +
      (sigText ? `\n\n-- \n${sigText}` : "") +
      (c.quoted ? `\n\n${c.quoted.header}\n${c.quoted.text.split("\n").map((l) => "> " + l).join("\n")}` : "");
    const html =
      `<div style="font-family:-apple-system,'Segoe UI',sans-serif;font-size:14px;line-height:1.5;color:#14213d">` +
      // Stessa pulizia della firma: restano solo tag e stili sicuri per le email
      (c.bodyHtml ? sanitizeSignature(c.bodyHtml) : textToHtml(c.body.trimEnd())) +
      "<!--cobalto-links-->" +
      (sigHtml ? `<div class="cobalto-signature" style="margin-top:16px">${sigHtml}</div>` : "") +
      (c.quoted
        ? `<br><div style="color:#4a5a80">${escapeHtml(c.quoted.header).replace(/\n/g, "<br>")}</div>` +
          `<blockquote style="margin:8px 0 0;padding-left:12px;border-left:2px solid #c9d6f5">${c.quoted.html}</blockquote>`
        : "") +
      `</div>`;

    c.sending = true;
    try {
      await api.send(
        acc.id,
        {
          to,
          cc: split(c.cc),
          bcc: split(c.bcc),
          subject: c.subject,
          text,
          html,
          inReplyTo: c.inReplyTo,
          references: c.references,
          attachments: c.attachments,
          forwardOf: c.forwardOf,
        },
        this.folders[acc.id]?.find((f) => f.role === "sent")?.path ?? null,
      );
      // Chi riceve le tue email è il contatto più prezioso da suggerire
      learn(acc.id, [...to, ...split(c.cc), ...split(c.bcc)].map(parseAddress), 3, acc.email);
      if ((c.mode === "reply" || c.mode === "replyAll") && c.source) {
        const env = this.messages.find((m) => m.uid === c.source!.uid);
        if (env) env.answered = true;
      }
      this.compose = null;
      this.toast("Messaggio inviato");
    } catch (e) {
      c.sending = false;
      this.toast(errorText(e), "error");
    }
  }

  // ---------- Account ----------

  async accountSaved(acc: Account) {
    this.accounts = await api.accounts();
    this.showSetup = false;
    this.editAccount = null;
    this.selectAccount(acc.id);
    this.loadFolders(acc.id);
    this.toast(`${acc.email} è pronto`);
  }

  /** Casella condivisa attivata dalle impostazioni: compare subito nel selettore. */
  async sharedAdded(acc: Account) {
    this.accounts = await api.accounts();
    this.loadFolders(acc.id);
    this.toast(`${acc.email} è ora visibile in Cobalto`);
  }

  async removeAccount(id: string) {
    await api.removeAccount(id);
    // Con l'account se ne vanno anche le sue caselle condivise
    this.accounts = this.accounts.filter((a) => a.id !== id && a.sharedOf !== id);
    delete this.folders[id];
    if (this.accountId === id) {
      this.accountId = null;
      this.messages = [];
      this.clearSelection();
      if (this.accounts[0]) this.selectAccount(this.accounts[0].id);
      else this.showSetup = true;
    }
  }

  // ---------- Notifiche ----------

  toast(text: string, kind: Toast["kind"] = "info", action?: Toast["action"]) {
    const id = ++this.toastId;
    this.toasts.push({ id, text, kind, action });
    setTimeout(() => this.dismiss(id), kind === "error" ? 7000 : action ? 5000 : 3000);
  }

  dismiss(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }
}

export const mail = new MailState();
