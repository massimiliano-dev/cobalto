// Menu dei comandi sui messaggi, gli stessi nella barra in alto e nel clic destro (come in Outlook)
import { mail, type ListFilter, type SortBy } from "./state.svelte";
import { CATEGORIES } from "./local.svelte";
import { folderLabel } from "./folders";
import { dayAt, nextDay } from "./format";
import type { MenuItem } from "./Menu.svelte";

const HOUR = 3_600_000;

export function moveItems(): MenuItem[] {
  const targets = mail.currentFolders.filter((f) => f.path !== mail.folder && f.role !== "all");
  return targets.map((f) => ({ label: " ".repeat(Math.min(f.depth, 3)) + folderLabel(f), icon: "folder", run: () => mail.moveTo(f.path) }));
}

export function categoryItems(): MenuItem[] {
  const env = mail.visible.find((m) => m.uid === (mail.multi[0] ?? mail.selectedUid));
  const current = env ? (mail.tagOf(env)?.cats ?? []) : [];
  return [
    ...CATEGORIES.map((c, i) => ({ label: c.name, color: c.color, checked: current.includes(i), run: () => mail.toggleCategory(i) })),
    { sep: true },
    { label: "Rimuovi tutte le categorie", icon: "x", run: () => mail.clearCategories() },
  ];
}

export function flagItems(): MenuItem[] {
  // Questa settimana = venerdì (o oggi, se è già venerdì o weekend); settimana prossima = lunedì
  const day = new Date().getDay();
  const friday = dayAt(day >= 5 || day === 0 ? 0 : 5 - day, 17);
  return [
    { label: "Oggi", icon: "flag", run: () => mail.setFlag(dayAt(0, 17)) },
    { label: "Domani", icon: "flag", run: () => mail.setFlag(dayAt(1, 17)) },
    { label: "Questa settimana", icon: "flag", run: () => mail.setFlag(friday) },
    { label: "Settimana prossima", icon: "flag", run: () => mail.setFlag(nextDay(1, 17)) },
    { label: "Nessuna data", icon: "flag", run: () => mail.setFlag(null) },
    { label: "Scegli una data…", icon: "calendar", pick: (ms) => mail.setFlag(ms) },
    { sep: true },
    { label: "Segna come completato", icon: "check", run: () => mail.clearFlag(true) },
    { label: "Cancella contrassegno", icon: "x", run: () => mail.clearFlag(false) },
  ];
}

export function snoozeItems(): MenuItem[] {
  const now = new Date();
  const items: MenuItem[] = [];
  if (now.getHours() < 17) items.push({ label: "Più tardi oggi", hint: "+3 h", icon: "clock", run: () => mail.snooze(Date.now() + 3 * HOUR) });
  items.push({ label: "Domani", hint: "8:00", icon: "clock", run: () => mail.snooze(dayAt(1, 8)) });
  if (now.getDay() >= 1 && now.getDay() <= 4) items.push({ label: "Questo fine settimana", hint: "sab 8:00", icon: "clock", run: () => mail.snooze(nextDay(6, 8)) });
  items.push({ label: "Settimana prossima", hint: "lun 8:00", icon: "clock", run: () => mail.snooze(nextDay(1, 8)) });
  items.push({ sep: true }, { label: "Scegli data e ora…", icon: "calendar", pick: (ms) => mail.snooze(ms) });
  return items;
}

export function reportItems(): MenuItem[] {
  return [
    { label: "Segnala come posta indesiderata", icon: "junk", disabled: !mail.folderByRole("junk"), run: () => mail.reportJunk() },
    { label: "Blocca mittente", icon: "ban", run: () => mail.blockSender() },
  ];
}

export function sendLaterItems(send: (at: number) => void): MenuItem[] {
  return [
    { heading: "Invia più tardi" },
    { label: "Domani mattina", hint: "8:00", icon: "clock", run: () => send(dayAt(1, 8)) },
    { label: "Lunedì mattina", hint: "8:00", icon: "clock", run: () => send(nextDay(1, 8)) },
    { label: "Scegli data e ora…", icon: "calendar", pick: send },
  ];
}

/** Clic destro su un messaggio (o sulla selezione). */
export function contextItems(): MenuItem[] {
  const many = mail.multi.length > 1;
  const one = !many && mail.selectedUid != null;
  const envs = mail.selectionUids().map((u) => mail.visible.find((x) => x.uid === u));
  const unread = envs.some((e) => e && !e.seen);
  const pinned = envs.some((e) => e && mail.tagOf(e)?.pin);
  const items: MenuItem[] = [
    { label: "Rispondi", icon: "reply", hint: "R", disabled: !one, run: () => mail.reply("reply") },
    { label: "Rispondi a tutti", icon: "replyAll", hint: "A", disabled: !one, run: () => mail.reply("replyAll") },
    { label: "Inoltra", icon: "forward", hint: "F", disabled: !one, run: () => mail.reply("forward") },
    { sep: true },
    { label: "Elimina", icon: "trash", hint: "#", run: () => mail.trash() },
    { label: "Archivia", icon: "archive", hint: "E", run: () => mail.archive() },
    { label: "Sposta in", icon: "folder", items: moveItems() },
    { sep: true },
    { label: unread ? "Segna come letto" : "Segna come da leggere", icon: unread ? "mailOpen" : "mail", hint: "U", run: () => mail.toggleSeen() },
    { label: "Categorizza", icon: "tag", items: categoryItems() },
    { label: "Contrassegna", icon: "flag", items: flagItems() },
    { label: pinned ? "Togli dall'alto" : "Aggiungi in alto", icon: "pinned", run: () => mail.togglePin() },
    { label: "Posticipa", icon: "clock", items: snoozeItems() },
    { sep: true },
    { label: "Segnala", icon: "junk", items: reportItems() },
    { label: "Pulisci", icon: "broom", disabled: many, run: () => mail.sweep() },
  ];
  if (mail.showsTabs) {
    const other = mail.inboxTab === "other";
    items.push({ label: other ? "Sposta sempre in Evidenziata" : "Sposta sempre in Altra", icon: "inbox", run: () => mail.sendTo(other ? "focused" : "other") });
  }
  if (one) {
    items.push({ sep: true }, { label: "Stampa", icon: "print", run: () => mail.print() }, { label: "Salva come file .eml", icon: "download", run: () => mail.saveEml() });
  }
  return items;
}

const FILTERS: [ListFilter, string][] = [
  ["all", "Tutti"],
  ["unread", "Non letti"],
  ["flagged", "Contrassegnati"],
  ["tome", "A me"],
  ["attachments", "Con file"],
];
export const filterLabel = (f: ListFilter) => FILTERS.find(([k]) => k === f)?.[1] ?? "";

const SORTS: [SortBy, string, string, string][] = [
  ["date", "Data", "Più recenti in alto", "Meno recenti in alto"],
  ["from", "Mittente", "Dalla Z alla A", "Dalla A alla Z"],
  ["subject", "Oggetto", "Dalla Z alla A", "Dalla A alla Z"],
  ["size", "Dimensione", "Più grandi in alto", "Più piccoli in alto"],
];

/** Filtro e ordinamento, come il menu a imbuto di Outlook. */
export function filterItems(): MenuItem[] {
  const sort = SORTS.find(([k]) => k === mail.sort.by) ?? SORTS[0];
  return [
    { heading: "Filtra" },
    ...FILTERS.map(([f, label]): MenuItem => ({ label, checked: mail.filter === f, run: () => mail.setFilter(f) })),
    { sep: true },
    { heading: "Ordina per" },
    ...SORTS.map(([by, label]): MenuItem => ({ label, checked: mail.sort.by === by, run: () => mail.setSort(by) })),
    { sep: true },
    { label: sort[2], checked: mail.sort.desc, run: () => mail.setSort(sort[0], true) },
    { label: sort[3], checked: !mail.sort.desc, run: () => mail.setSort(sort[0], false) },
  ];
}
