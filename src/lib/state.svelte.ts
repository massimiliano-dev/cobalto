import {
  api,
  errorText,
  type Account,
  type Draft,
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
import { formatAddr, fullDate, textToHtml, escapeHtml, displayName, when } from "./format";
import { sanitizeSignature, signatureHtml, signatureText } from "./signature";
import { providerLabel } from "./ai";
import { learn, parseAddress } from "./contacts";
import { cal } from "./calendar.svelte";
import { baseSubject, buildThreads, matchLocal, type Thread } from "./threads";
import { local, type Scheduled, type Snoozed, type Tag } from "./local.svelte";
import type { MenuItem } from "./Menu.svelte";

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
  importance: "high" | "low" | null;
  readReceipt: boolean;
}

export type ListFilter = "all" | "unread" | "flagged" | "tome" | "attachments";
export type SortBy = "date" | "from" | "subject" | "size";

export interface Confirm {
  title: string;
  text: string;
  /** Casella facoltativa (es. "anche quelli futuri") */
  check?: string;
  ok: string;
  run: (checked: boolean) => void;
}

/** Secondi per annullare un invio, come in Outlook */
const UNDO_SEND_MS = 10_000;
const SNOOZE_FOLDER = "Posticipati";

const LAST_KEY = "cobalto:last";
const THREADED_KEY = "cobalto:threaded";
const SORT_KEY = "cobalto:sort";
const FOCUSED_KEY = "cobalto:focused";

function readThreaded(): boolean {
  try {
    return localStorage.getItem(THREADED_KEY) !== "0";
  } catch {
    return true;
  }
}

function readPref<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

const single = (m: Envelope): Thread => ({ id: m.uid, messages: [m], latest: m, unread: m.seen ? 0 : 1, flagged: m.flagged, hasAttachments: m.hasAttachments });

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
  /** Menu aperto (contestuale o della barra dei comandi): uno alla volta */
  menu = $state<{ items: MenuItem[]; x: number; y: number; flipY?: number } | null>(null);
  confirm = $state<Confirm | null>(null);

  /** Righe selezionate con ⌘/Maiusc o con le caselle (uid del messaggio più recente di ciascuna) */
  multi = $state<number[]>([]);
  /** Caselle di selezione sempre visibili */
  selectMode = $state(false);
  private anchor: number | null = null;

  filter = $state<ListFilter>("all");
  filterResults = $state<Envelope[] | null>(null);
  filtering = $state(false);
  private filterToken = 0;
  sort = $state<{ by: SortBy; desc: boolean }>(readPref(SORT_KEY, { by: "date", desc: true }));
  /** Posta evidenziata: schede Evidenziata/Altra nella Posta in arrivo */
  focusedOn = $state<boolean>(readPref(FOCUSED_KEY, true));
  inboxTab = $state<"focused" | "other">("focused");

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
  visible = $derived(this.searchResults ?? this.filterResults ?? this.messages);
  showsTabs = $derived(
    this.focusedOn && !this.searchResults && (this.currentFolder ? this.currentFolder.role === "inbox" : this.folder.toUpperCase() === "INBOX"),
  );
  /** Lista per conversazioni (si può spegnere dalle impostazioni) */
  threaded = $state(readThreaded());
  /** Righe della lista: conversazioni, oppure un messaggio per riga */
  rows = $derived.by<Thread[]>(() => {
    let list = this.visible;
    if (this.showsTabs) list = list.filter((m) => this.isOther(m) === (this.inboxTab === "other"));
    return this.sorted(this.threaded ? buildThreads(list) : list.map(single));
  });
  selectedThread = $derived(this.rows.find((t) => t.messages.some((m) => m.uid === this.selectedUid)) ?? null);

  /** UID appena arrivati o ripristinati: solo loro entrano in lista con l'animazione */
  fresh = new Set<number>();
  private lastUid: Record<string, number> = {};
  private unseenByAccount = $state<Record<string, number>>({});
  private checking = false;
  private recheck = false;
  private bgSyncing = false;
  private loadingMore = false;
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
      const [accounts, settings] = await Promise.all([api.accounts(), api.settings(), local.load().catch(() => {})]);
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
    // Invii programmati e messaggi posticipati: anche quelli scaduti ad app chiusa partono ora
    for (const item of local.outbox) this.armOutbox(item.at);
    this.wakeSnoozed();
    setInterval(() => {
      this.flushOutbox();
      this.wakeSnoozed();
    }, 60_000);
    // Prossime riunioni: avvisi e contesto dell'assistente anche senza aprire il calendario
    cal.start();
    // Tornando sull'app si ricontrolla subito: badge e notifiche non restano indietro
    window.addEventListener("focus", () => this.checkInboxes());
    // Push dal server (IDLE): nuova posta e letture da altri dispositivi in un paio di secondi.
    // Gli avvisi arrivano a raffiche (EXISTS, RECENT, FETCH): si aspetta che finiscano
    let pushed: ReturnType<typeof setTimeout> | undefined;
    let mine = false;
    listen<string>("inbox-changed", (e) => {
      mine ||= e.payload === this.accountId;
      clearTimeout(pushed);
      pushed = setTimeout(() => {
        this.checkInboxes();
        if (mine && this.currentFolder?.role === "inbox") this.backgroundSync();
        mine = false;
      }, 500);
    });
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

  /** Nuova posta su tutti gli account, in parallelo: un server lento non fa aspettare gli altri. */
  private async checkInboxes() {
    if (this.checking) {
      this.recheck = true; // avviso arrivato a metà controllo: si rifà appena finito
      return;
    }
    this.checking = true;
    do {
      this.recheck = false;
      await Promise.all(this.accounts.map((acc) => this.checkInbox(acc)));
    } while (this.recheck);
    this.checking = false;
  }

  /** Notifiche di sistema, numero sul Dock e regole per un account. */
  private async checkInbox(acc: Account) {
    api.watch(acc.id).catch(() => {});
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
      const moved = this.applyRules(acc.id, inboxPath, res.new);
      const arrived = res.new.filter((m) => !moved.has(m.uid));
      if (known !== undefined && arrived.length) {
        await this.notify(acc, arrived);
        if (acc.id === this.accountId && this.currentFolder?.role === "inbox") this.backgroundSync();
      }
    } catch {
      // Rete assente o account da ricollegare: lo dirà la prossima azione esplicita
    }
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
    this.inboxTab = "focused";
    this.clearSelection();
    this.clearSearch();
    this.resetFilter();
    this.loadFolder();
    if (!this.folders[id]) this.loadFolders(id);
  }

  selectFolder(path: string) {
    this.folder = path;
    this.clearSelection();
    this.clearSearch();
    this.resetFilter();
    this.loadFolder();
  }

  clearSelection() {
    this.multi = [];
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
      if (this.folders[accountId]?.find((f) => f.path === folder)?.role === "inbox") {
        const moved = this.applyRules(accountId, folder, page.messages);
        page.messages = page.messages.filter((m) => !moved.has(m.uid));
      }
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
    // Non durante la prima pagina: al suo arrivo rimpiazzerebbe quella dopo, lasciando un buco
    if (!this.accountId || !this.hasMore || this.listLoading || this.loadingMore || this.syncing || this.searchResults || this.filterResults) return;
    const token = this.loadToken;
    this.listLoading = this.loadingMore = true;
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
      this.listLoading = this.loadingMore = false;
    }
  }

  async refresh() {
    if (this.accountId) this.loadFolders(this.accountId);
    await this.loadFolder();
  }

  private async backgroundSync() {
    if (!this.accountId || this.syncing || this.bgSyncing || document.hidden || this.searchResults || this.filterResults) return;
    const accountId = this.accountId;
    const folder = this.folder;
    const token = this.loadToken;
    this.bgSyncing = true;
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
    } finally {
      this.bgSyncing = false;
    }
  }

  // ---------- Ricerca ----------

  private searchToken = 0;

  /** Risultati istantanei dai messaggi già caricati, a ogni tasto. */
  searchLocal(q: string) {
    this.query = q;
    if (!q.trim()) return this.clearSearch();
    this.resetFilter();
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
    if (next === i) return;
    this.multi = [];
    this.anchor = rows[next].latest.uid;
    this.open(rows[next].latest.uid);
  }

  /** I messaggi su cui agisce un comando: tutta la conversazione, se la lista è per conversazioni. */
  private targetUids(uid: number | null): number[] {
    if (uid == null) return [];
    const t = this.rows.find((r) => r.messages.some((m) => m.uid === uid));
    return t ? t.messages.map((m) => m.uid) : [uid];
  }

  // ---------- Selezione (come Outlook: clic, ⌘-clic, Maiusc-clic, caselle) ----------

  private find(uid: number): Envelope | undefined {
    return this.visible.find((m) => m.uid === uid);
  }

  private envs(uids: number[]): Envelope[] {
    return uids.map((u) => this.find(u)).filter((m): m is Envelope => !!m);
  }

  isSelected(t: Thread): boolean {
    return this.multi.length ? this.multi.includes(t.latest.uid) : t.messages.some((m) => m.uid === this.selectedUid);
  }

  /** Righe su cui agisce un comando: quelle spuntate, altrimenti quella aperta. */
  private heads(): number[] {
    if (this.multi.length) return this.multi;
    return this.selectedUid == null ? [] : [this.selectedUid];
  }

  /** Tutti i messaggi coinvolti, conversazioni intere comprese. */
  selectionUids(): number[] {
    return [...new Set(this.heads().flatMap((u) => this.targetUids(u)))];
  }

  /** I messaggi trascinati: la selezione se la riga ne fa parte, altrimenti la sola riga. */
  dragUids(t: Thread): number[] {
    return this.isSelected(t) ? this.selectionUids() : t.messages.map((m) => m.uid);
  }

  private targets(uid?: number | null): number[] {
    return uid != null ? this.targetUids(uid) : this.selectionUids();
  }

  /** Messaggi di riferimento per contrassegni, categorie e "in alto": uno per riga. */
  private headEnvs(uid?: number | null): Envelope[] {
    return this.envs(uid != null ? [uid] : this.heads());
  }

  click(t: Thread, e: MouseEvent) {
    const id = t.latest.uid;
    if (e.shiftKey && this.anchor != null) {
      const ids = this.rows.map((r) => r.latest.uid);
      const a = ids.indexOf(this.anchor);
      const b = ids.indexOf(id);
      if (a >= 0 && b >= 0) {
        this.multi = ids.slice(Math.min(a, b), Math.max(a, b) + 1);
        return;
      }
    }
    if (e.metaKey || e.ctrlKey || this.selectMode) return this.check(id);
    this.multi = [];
    this.anchor = id;
    this.open(id);
  }

  /** Casella di una riga (o ⌘-clic): la aggiunge o la toglie dalla selezione. */
  check(id: number) {
    const start = this.multi.length ? this.multi : this.selectMode ? [] : this.heads().map((u) => this.rows.find((t) => t.messages.some((m) => m.uid === u))?.latest.uid ?? u);
    const next = start.includes(id) ? start.filter((u) => u !== id) : [...start, id];
    this.anchor = id;
    if (!next.length) return this.clearSelection();
    if (next.length === 1 && !this.selectMode) {
      this.multi = [];
      this.open(next[0]);
      return;
    }
    this.multi = next;
    if (next.length === 1) this.open(next[0]);
  }

  selectAll() {
    this.multi = this.rows.map((t) => t.latest.uid);
  }

  // ---------- Ordinamento, filtri, Posta evidenziata ----------

  tagOf(m: Envelope): Tag | undefined {
    return this.accountId ? local.tag(local.key(this.accountId, this.folder, m)) : undefined;
  }

  /** Categorie, "in alto" e scadenza di una riga (di tutta la conversazione). */
  rowTag(t: Thread): { cats: number[]; pin: boolean; due: number | null | undefined; done: boolean } {
    const tags = t.messages.map((m) => this.tagOf(m)).filter((x): x is Tag => !!x);
    return {
      cats: [...new Set(tags.flatMap((x) => x.cats ?? []))].sort(),
      pin: tags.some((x) => x.pin),
      due: t.flagged ? tags.find((x) => x.due !== undefined)?.due : undefined,
      done: !t.flagged && tags.some((x) => x.done),
    };
  }

  isOther(m: Envelope): boolean {
    const rule = local.rule(m.from.email);
    return rule === "other" || (rule !== "focused" && !!m.bulk);
  }

  private sorted(rows: Thread[]): Thread[] {
    const { by, desc } = this.sort;
    const key = (t: Thread): string | number =>
      by === "from"
        ? displayName(t.latest.from).toLowerCase()
        : by === "subject"
          ? baseSubject(t.latest.subject)
          : by === "size"
            ? t.messages.reduce((n, m) => n + m.size, 0)
            : t.latest.date;
    const pinned = new Set(rows.filter((t) => t.messages.some((m) => this.tagOf(m)?.pin)).map((t) => t.id));
    return [...rows].sort((a, b) => {
      const p = Number(pinned.has(b.id)) - Number(pinned.has(a.id));
      if (p) return p;
      const ka = key(a);
      const kb = key(b);
      return (ka < kb ? -1 : ka > kb ? 1 : 0) * (desc ? -1 : 1) || b.latest.date - a.latest.date;
    });
  }

  setSort(by: SortBy, desc = by === "date" || by === "size") {
    this.sort = { by, desc };
    writePref(SORT_KEY, this.sort);
  }

  setFocused(on: boolean) {
    this.focusedOn = on;
    this.inboxTab = "focused";
    writePref(FOCUSED_KEY, on);
  }

  private resetFilter() {
    this.filterToken++;
    this.filter = "all";
    this.filterResults = null;
    this.filtering = false;
  }

  /** Filtro della lista: subito sui messaggi caricati, poi su tutta la cartella dal server. */
  async setFilter(f: ListFilter) {
    this.clearSearch();
    this.resetFilter();
    this.multi = [];
    this.filter = f;
    const accountId = this.accountId;
    if (f === "all" || !accountId) return;
    const token = this.filterToken;
    const folder = this.folder;
    const me = this.account?.email.toLowerCase() ?? "";
    const pred = (m: Envelope) =>
      f === "unread" ? !m.seen : f === "flagged" ? m.flagged : f === "attachments" ? m.hasAttachments : m.to.some((a) => a.email.toLowerCase() === me);
    this.filterResults = this.messages.filter(pred);
    this.filtering = true;
    try {
      const remote = await api.filter(accountId, folder, f);
      if (token !== this.filterToken) return;
      // I messaggi già in lista restano gli stessi oggetti: letture e contrassegni valgono ovunque
      const mine = this.messages.filter(pred);
      const known = new Set(mine.map((m) => m.uid));
      const merged = [...mine, ...this.overlay(accountId, folder, remote).filter((m) => !known.has(m.uid))];
      this.filterResults = merged.sort((a, b) => b.date - a.date);
    } catch (e) {
      if (token === this.filterToken) this.toast(errorText(e), "error");
    } finally {
      if (token === this.filterToken) this.filtering = false;
    }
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

  private async flagEnvs(envs: Envelope[], on: boolean) {
    const changed = envs.filter((e) => e.flagged !== on);
    if (!changed.length || !this.accountId) return;
    for (const e of changed) e.flagged = on;
    if (this.message && changed.some((e) => e.uid === this.message!.uid)) this.message.flagged = on;
    try {
      await api.flag(this.accountId, this.folder, changed.map((e) => e.uid), "flagged", on);
    } catch (e) {
      for (const c of changed) c.flagged = !on;
      if (this.message && changed.some((c) => c.uid === this.message!.uid)) this.message.flagged = !on;
      this.toast(errorText(e), "error");
    }
  }

  private retag(envs: Envelope[], patch: (t: Tag | undefined) => Partial<Tag>) {
    if (!this.accountId) return;
    for (const e of envs) {
      const key = local.key(this.accountId, this.folder, e);
      local.setTag(key, patch(local.tag(key)));
    }
  }

  async toggleFlag(uid?: number | null) {
    const envs = this.headEnvs(uid);
    const on = !envs.every((e) => e.flagged);
    this.retag(envs, () => ({ due: on ? null : undefined, done: false }));
    await this.flagEnvs(envs, on);
  }

  /** Contrassegno con scadenza (Oggi, Domani…): null = senza data. */
  async setFlag(due: number | null) {
    const envs = this.headEnvs();
    this.retag(envs, () => ({ due, done: false }));
    await this.flagEnvs(envs, true);
  }

  /** Toglie il contrassegno; "completato" lascia la spunta verde come in Outlook. */
  async clearFlag(done: boolean) {
    const envs = this.headEnvs();
    this.retag(envs, () => ({ due: undefined, done }));
    await this.flagEnvs(envs, false);
  }

  toggleCategory(i: number) {
    const envs = this.headEnvs();
    const all = envs.every((e) => this.tagOf(e)?.cats?.includes(i));
    this.retag(envs, (t) => ({ cats: all ? (t?.cats ?? []).filter((c) => c !== i) : [...new Set([...(t?.cats ?? []), i])].sort() }));
  }

  clearCategories() {
    this.retag(this.headEnvs(), () => ({ cats: [] }));
  }

  togglePin(uid?: number | null) {
    const envs = this.headEnvs(uid);
    const on = !envs.every((e) => this.tagOf(e)?.pin);
    this.retag(envs, () => ({ pin: on }));
  }

  async toggleSeen(uid?: number | null) {
    const many = uid == null && this.multi.length > 1;
    const envs = this.envs(this.targets(uid));
    if (!envs.length || !this.accountId) return;
    // Se c'è qualcosa da leggere si segna tutto letto; altrimenti torna da leggere (l'ultimo della conversazione)
    const value = envs.some((e) => !e.seen);
    const changed = value ? envs.filter((e) => !e.seen) : many ? envs : [envs[envs.length - 1]];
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

  archive(uid?: number | null) {
    const dest = this.folderByRole("archive") ?? this.folderByRole("all");
    if (!dest) return this.toast("Nessuna cartella Archivio su questo account", "error");
    if (this.folder === dest.path) return;
    this.removeWithUndo(this.targets(uid), "Archiviato", (acc, folder, uids) => api.move(acc, folder, uids, dest.path));
  }

  trash(uid?: number | null) {
    const trash = this.folderByRole("trash");
    if (!trash || this.folder === trash.path) {
      this.removeWithUndo(this.targets(uid), "Eliminato definitivamente", (acc, folder, uids) => api.deleteForever(acc, folder, uids));
    } else {
      this.removeWithUndo(this.targets(uid), "Spostato nel cestino", (acc, folder, uids) => api.move(acc, folder, uids, trash.path));
    }
  }

  moveTo(path: string, uids: number[] = this.selectionUids()) {
    if (path === this.folder) return;
    const f = this.currentFolders.find((x) => x.path === path);
    this.removeWithUndo(uids, `Spostato in ${f?.name ?? path}`, (acc, folder, list) => api.move(acc, folder, list, path));
  }

  /**
   * UI ottimistica: il messaggio sparisce subito, l'operazione sul server parte
   * dopo qualche secondo così "Annulla" non richiede un secondo viaggio sul server.
   */
  private removeWithUndo(
    uids: number[],
    label: string,
    op: (accountId: string, folder: string, uids: number[]) => Promise<void>,
    onUndo?: () => void,
  ) {
    if (!uids.length || !this.accountId) return;
    const accountId = this.accountId;
    const folder = this.folder;
    const list = this.searchResults ?? this.filterResults ?? this.messages;
    const index = list.findIndex((m) => uids.includes(m.uid));
    if (index < 0) return;
    const wasMulti = this.multi.length > 0;
    this.multi = [];
    const removed = list.filter((m) => uids.includes(m.uid));
    for (const env of removed) list.splice(list.indexOf(env), 1);
    if (list !== this.messages) this.messages = this.messages.filter((m) => !uids.includes(m.uid));
    const unseen = removed.filter((e) => !e.seen).length;
    if (unseen) this.bumpUnseen(-unseen);
    for (const u of uids) this.touch(accountId, folder, u, { removed: true });

    if (wasMulti || (this.selectedUid != null && uids.includes(this.selectedUid))) {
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
        onUndo?.();
        for (const u of uids) {
          this.pending.delete(u);
          this.touch(accountId, folder, u, { removed: false });
        }
        if (this.accountId !== accountId || this.folder !== folder) return;
        const target = this.searchResults ?? this.filterResults ?? this.messages;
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

  /** Rispondi/Inoltra dalla barra o dal clic destro, anche se il messaggio si sta ancora aprendo. */
  async reply(mode: "reply" | "replyAll" | "forward") {
    const uid = this.selectedUid;
    if (this.multi.length > 1 || uid == null || !this.accountId) return;
    const m = this.message?.uid === uid ? this.message : await api.message(this.accountId, this.folder, uid).catch(() => null);
    if (m) this.startCompose(mode, m);
  }

  async saveEml() {
    const uid = this.selectedUid;
    if (!this.accountId || uid == null) return;
    try {
      const path = await api.saveEml(this.accountId, this.folder, uid, this.find(uid)?.subject || "messaggio");
      this.toast("Salvato in Download", "info", { label: "Mostra", run: () => revealItemInDir(path) });
    } catch (e) {
      this.toast(errorText(e), "error");
    }
  }

  print() {
    if (this.message) api.print().catch((e) => this.toast(errorText(e), "error"));
  }

  openMenu(items: MenuItem[], x: number, y: number, flipY?: number) {
    this.menu = { items, x, y, flipY };
  }

  /** Menu sotto un pulsante (o sopra, se sotto non c'è posto). */
  menuAt(e: MouseEvent, items: MenuItem[]) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    this.openMenu(items, r.left, r.bottom + 4, r.top - 4);
  }

  /** Segna come letti tutti i messaggi di una cartella, anche quelli non caricati. */
  async markAllRead(path = this.folder) {
    const accountId = this.accountId;
    if (!accountId) return;
    const f = this.currentFolders.find((x) => x.path === path);
    if (path === this.folder) {
      for (const m of this.messages) {
        if (m.seen) continue;
        m.seen = true;
        this.touch(accountId, path, m.uid, { seen: true });
      }
    }
    this.touchedFolders.set(`${accountId}|${path}`, Date.now());
    if (f) f.unseen = 0;
    if (f?.role === "inbox") this.unseenByAccount[accountId] = 0;
    try {
      await api.markAllRead(accountId, path);
      this.syncUnseen(accountId, path);
    } catch (e) {
      this.toast(errorText(e), "error");
      this.loadFolders(accountId);
    }
  }

  // ---------- Posticipa, Pulisci, Blocca, Altra ----------

  /** Il messaggio sparisce e torna nella cartella, da leggere, all'ora scelta (serve Cobalto aperto). */
  async snooze(until: number) {
    const accountId = this.accountId;
    if (!accountId) return;
    const folder = this.folder;
    const uids = this.selectionUids();
    const envs = this.envs(uids).filter((m) => m.messageId);
    if (!envs.length) return this.toast("Questo messaggio non si può posticipare", "error");
    let dest: string;
    try {
      dest = await api.ensureFolder(accountId, SNOOZE_FOLDER);
    } catch (e) {
      return this.toast(errorText(e), "error");
    }
    if (dest === folder) return;
    if (!this.currentFolders.some((f) => f.path === dest)) this.loadFolders(accountId);
    const items: Snoozed[] = envs.map((m) => ({ accountId, messageId: m.messageId!, folder, from: dest, until, subject: m.subject }));
    local.snoozed.push(...items);
    local.save("snoozed");
    const ids = new Set(items.map((i) => i.messageId));
    this.removeWithUndo(uids, `Posticipato a ${when(until)}`, (acc, f, list) => api.move(acc, f, list, dest), () => {
      local.snoozed = local.snoozed.filter((s) => !(s.accountId === accountId && ids.has(s.messageId) && s.until === until));
      local.save("snoozed");
    });
  }

  private waking = false;

  private async wakeSnoozed() {
    if (this.waking) return;
    this.waking = true;
    try {
      for (const s of local.snoozed.filter((x) => x.until <= Date.now())) {
        try {
          const uid = await api.findMessage(s.accountId, s.from, s.messageId);
          if (uid != null) {
            await api.flag(s.accountId, s.from, [uid], "seen", false);
            await api.move(s.accountId, s.from, [uid], s.folder);
            this.toast(`Torna da leggere: ${s.subject || "(senza oggetto)"}`);
          }
          // Spostato a mano nel frattempo: il promemoria non serve più
          local.snoozed = local.snoozed.filter((x) => !(x.accountId === s.accountId && x.messageId === s.messageId));
          local.save("snoozed");
          if (s.accountId === this.accountId && s.folder === this.folder) this.backgroundSync();
        } catch {
          // Rete assente: riprova al prossimo giro
        }
      }
    } finally {
      this.waking = false;
    }
  }

  /** Pulisci: nel cestino tutta la posta del mittente in questa cartella, e volendo anche la futura. */
  sweep() {
    const env = this.headEnvs()[0];
    const accountId = this.accountId;
    const trash = this.folderByRole("trash");
    if (!env || !accountId) return;
    if (!trash || trash.path === this.folder) return this.toast("Nessun cestino su questo account", "error");
    const folder = this.folder;
    const sender = env.from.email.toLowerCase();
    this.confirm = {
      title: `Pulisci i messaggi di ${displayName(env.from)}`,
      text: `Tutti i messaggi di ${sender} in questa cartella vanno nel cestino.`,
      check: "Anche quelli che arriveranno",
      ok: "Pulisci",
      run: async (future) => {
        if (future) local.setRule(sender, "trash");
        try {
          const n = await api.sweep(accountId, folder, sender, trash.path);
          const gone = (m: Envelope) => m.from.email.toLowerCase() === sender;
          if (this.accountId === accountId && this.folder === folder) {
            const unseen = this.messages.filter((m) => gone(m) && !m.seen).length;
            this.messages = this.messages.filter((m) => !gone(m));
            if (this.searchResults) this.searchResults = this.searchResults.filter((m) => !gone(m));
            if (this.filterResults) this.filterResults = this.filterResults.filter((m) => !gone(m));
            if (unseen) this.bumpUnseen(-unseen);
            if (this.message?.from.email.toLowerCase() === sender) this.clearSelection();
            this.multi = [];
          }
          this.syncUnseen(accountId, folder);
          this.toast(n === 1 ? "1 messaggio nel cestino" : `${n} messaggi nel cestino`);
        } catch (e) {
          this.toast(errorText(e), "error");
        }
      },
    };
  }

  private selectedSenders(): string[] {
    return [...new Set(this.headEnvs().map((m) => m.from.email.toLowerCase()).filter(Boolean))];
  }

  /** Blocca: il messaggio va in Posta indesiderata e così quelli futuri dello stesso mittente. */
  blockSender() {
    const senders = this.selectedSenders();
    if (!senders.length) return;
    for (const s of senders) local.setRule(s, "junk");
    const dest = this.folderByRole("junk") ?? this.folderByRole("trash");
    const label = senders.length === 1 ? `${senders[0]} bloccato` : `${senders.length} mittenti bloccati`;
    if (!dest || dest.path === this.folder) return this.toast(label);
    this.removeWithUndo(this.selectionUids(), label, (acc, f, list) => api.move(acc, f, list, dest.path), () => {
      for (const s of senders) local.setRule(s, null);
    });
  }

  reportJunk() {
    const junk = this.folderByRole("junk");
    if (!junk) return this.toast("Nessuna cartella Posta indesiderata su questo account", "error");
    this.moveTo(junk.path);
  }

  /** Posta evidenziata: d'ora in poi i messaggi di questo mittente vanno nell'altra scheda. */
  sendTo(tab: "focused" | "other") {
    const senders = this.selectedSenders();
    for (const s of senders) local.setRule(s, tab);
    this.multi = [];
    this.clearSelection();
    if (senders.length) this.toast(`${senders.length === 1 ? senders[0] : `${senders.length} mittenti`}: d'ora in poi in ${tab === "other" ? "Altra" : "Evidenziata"}`);
  }

  /** Regole Pulisci e Blocca sui messaggi appena arrivati in Posta in arrivo; restituisce gli UID spostati. */
  private applyRules(accountId: string, inbox: string, messages: Envelope[]): Set<number> {
    const moved = new Set<number>();
    const folders = this.folders[accountId] ?? [];
    const byDest = new Map<string, number[]>();
    for (const m of messages) {
      const rule = local.rule(m.from.email);
      if (rule !== "trash" && rule !== "junk") continue;
      const dest = folders.find((f) => f.role === rule) ?? folders.find((f) => f.role === "trash");
      if (!dest || dest.path === inbox) continue;
      byDest.set(dest.path, [...(byDest.get(dest.path) ?? []), m.uid]);
      moved.add(m.uid);
    }
    for (const [dest, uids] of byDest) api.move(accountId, inbox, uids, dest).catch(() => {});
    return moved;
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
      importance: null,
      readReceipt: false,
    };
  }

  /**
   * Invio come in Outlook: il messaggio entra nella coda d'invio (salvata su disco) e parte
   * dopo i secondi per annullarlo, oppure all'ora scelta con "Invia più tardi".
   */
  send(at?: number) {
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
    const draft: Draft = {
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
      importance: c.importance,
      readReceipt: c.readReceipt,
    };
    const item: Scheduled = {
      id: crypto.randomUUID(),
      accountId: acc.id,
      at: at ?? Date.now() + UNDO_SEND_MS,
      draft,
      sentFolder: this.folders[acc.id]?.find((f) => f.role === "sent")?.path ?? null,
      compose: $state.snapshot(c),
      undo: !at,
    };
    local.outbox.push(item);
    local.save("outbox");
    this.compose = null;
    this.armOutbox(item.at);
    const undo = { label: "Annulla", run: () => this.editScheduled(item.id) };
    if (at) this.toast(`Invio programmato per ${when(at)}`, "info", undo);
    else this.toast("Invio in corso…", "info", undo, UNDO_SEND_MS);
  }

  /** In coda, da mostrare tra i programmati (non quelli in attesa dei secondi per annullare). */
  scheduled = $derived(local.outbox.filter((i) => !i.undo));

  /** Toglie un messaggio dalla coda e lo riapre nel composer (Annulla, Modifica). */
  editScheduled(id: string) {
    const item = local.outbox.find((i) => i.id === id);
    if (!item || this.sendingIds.has(id)) return;
    local.outbox = local.outbox.filter((i) => i.id !== id);
    local.save("outbox");
    this.compose = { ...(item.compose as ComposeState), key: Date.now(), sending: false };
  }

  sendNow(id: string) {
    const item = local.outbox.find((i) => i.id === id);
    if (!item) return;
    item.at = Date.now();
    delete item.error;
    local.save("outbox");
    this.flushOutbox();
  }

  private armOutbox(at: number) {
    setTimeout(() => this.flushOutbox(), Math.min(Math.max(0, at - Date.now()) + 50, 2 ** 31 - 1));
  }

  private sendingIds = new Set<string>();

  private async flushOutbox() {
    for (const item of local.outbox.filter((i) => i.at <= Date.now() && !i.error && !this.sendingIds.has(i.id))) {
      this.sendingIds.add(item.id);
      try {
        await api.send(item.accountId, item.draft, item.sentFolder);
        local.outbox = local.outbox.filter((i) => i.id !== item.id);
        local.save("outbox");
        this.afterSent(item);
        this.toast(item.undo ? "Messaggio inviato" : `Inviato: ${item.draft.subject || "(senza oggetto)"}`);
      } catch (e) {
        if (item.undo) {
          // Come prima: l'invio non è partito e il messaggio torna nel composer
          local.outbox = local.outbox.filter((i) => i.id !== item.id);
          if (!this.compose) this.compose = { ...(item.compose as ComposeState), key: Date.now(), sending: false };
        } else {
          item.error = errorText(e);
        }
        local.save("outbox");
        this.toast(errorText(e), "error");
      } finally {
        this.sendingIds.delete(item.id);
      }
    }
  }

  private afterSent(item: Scheduled) {
    const d = item.draft;
    const acc = this.accounts.find((a) => a.id === item.accountId);
    // Chi riceve le tue email è il contatto più prezioso da suggerire
    learn(item.accountId, [...d.to, ...d.cc, ...d.bcc].map(parseAddress), 3, acc?.email);
    const c = item.compose as ComposeState;
    if ((c.mode === "reply" || c.mode === "replyAll") && c.source) {
      const env = this.messages.find((m) => m.uid === c.source!.uid);
      if (env) env.answered = true;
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

  toast(text: string, kind: Toast["kind"] = "info", action?: Toast["action"], ms?: number) {
    const id = ++this.toastId;
    this.toasts.push({ id, text, kind, action });
    setTimeout(() => this.dismiss(id), ms ?? (kind === "error" ? 7000 : action ? 5000 : 3000));
  }

  dismiss(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }
}

export const mail = new MailState();
