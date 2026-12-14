import { api, type Draft, type Envelope } from "./api";

/** Dati di Outlook che IMAP non sa conservare: vivono su questo computer. */
export interface Tag {
  /** Indici in CATEGORIES */
  cats?: number[];
  pin?: boolean;
  /** Scadenza del contrassegno (ms); null = contrassegnato senza data */
  due?: number | null;
  done?: boolean;
}

/** Cosa fare con la posta di un mittente: regole create da Pulisci, Blocca e Sposta in Altra. */
export type SenderRule = "trash" | "junk" | "other" | "focused";

export interface Scheduled {
  id: string;
  accountId: string;
  /** Quando partire (ms) */
  at: number;
  draft: Draft;
  sentFolder: string | null;
  /** Lo stato del composer, per riaprirlo con "Modifica" o dopo un errore */
  compose: unknown;
  /** Annulla invio: pochi secondi, non compare tra i programmati */
  undo?: boolean;
  error?: string;
}

export interface Snoozed {
  accountId: string;
  messageId: string;
  /** Cartella in cui tornerà */
  folder: string;
  /** Cartella dei posticipati */
  from: string;
  until: number;
  subject: string;
}

// Le sei categorie predefinite di Outlook, nei colori di Cobalto
export const CATEGORIES = [
  { name: "Categoria rossa", color: "#e5484d" },
  { name: "Categoria arancione", color: "#f5821f" },
  { name: "Categoria gialla", color: "#f5b301" },
  { name: "Categoria verde", color: "#22a06b" },
  { name: "Categoria blu", color: "#0969da" },
  { name: "Categoria viola", color: "#8b5cf6" },
];

type Name = "tags" | "rules" | "outbox" | "snoozed";

class LocalData {
  tags = $state<Record<string, Tag>>({});
  rules = $state<Record<string, SenderRule>>({});
  outbox = $state<Scheduled[]>([]);
  snoozed = $state<Snoozed[]>([]);
  private timers = new Map<Name, ReturnType<typeof setTimeout>>();

  async load() {
    const [tags, rules, outbox, snoozed] = await Promise.all([
      api.localGet<Record<string, Tag>>("tags"),
      api.localGet<Record<string, SenderRule>>("rules"),
      api.localGet<Scheduled[]>("outbox"),
      api.localGet<Snoozed[]>("snoozed"),
    ]);
    this.tags = tags ?? {};
    this.rules = rules ?? {};
    this.outbox = outbox ?? [];
    this.snoozed = snoozed ?? [];
  }

  /** Salva sul disco; più modifiche ravvicinate fanno una sola scrittura (l'outbox subito: c'è posta dentro). */
  save(name: Name) {
    clearTimeout(this.timers.get(name));
    const write = () => api.localSet(name, $state.snapshot(this[name])).catch(() => {});
    if (name === "outbox") write();
    else this.timers.set(name, setTimeout(write, 300));
  }

  /** Chiave stabile anche se il messaggio cambia cartella (l'UID no, il Message-ID sì). */
  key(accountId: string, folder: string, m: Pick<Envelope, "uid" | "messageId">): string {
    return m.messageId ? `${accountId}|${m.messageId}` : `${accountId}|${folder}#${m.uid}`;
  }

  tag(key: string): Tag | undefined {
    return this.tags[key];
  }

  setTag(key: string, patch: Partial<Tag>) {
    const next: Tag = { ...this.tags[key], ...patch };
    if (!next.cats?.length) delete next.cats;
    if (!next.pin) delete next.pin;
    if (next.due === undefined) delete next.due;
    if (!next.done) delete next.done;
    if (Object.keys(next).length) this.tags[key] = next;
    else delete this.tags[key];
    this.save("tags");
  }

  rule(email: string): SenderRule | undefined {
    return this.rules[email.toLowerCase()];
  }

  setRule(email: string, rule: SenderRule | null) {
    const k = email.toLowerCase();
    if (rule) this.rules[k] = rule;
    else delete this.rules[k];
    this.save("rules");
  }
}

export const local = new LocalData();
