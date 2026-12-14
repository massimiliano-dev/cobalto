<script lang="ts">
  import { mail } from "./state.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import type { MenuItem } from "./Menu.svelte";
  import { categoryItems, filterItems, flagItems, moveItems, reportItems, snoozeItems } from "./commands";

  // Barra dei comandi di Outlook (barra multifunzione semplificata): Home e Visualizza
  let tab = $state<"home" | "view">("home");

  let has = $derived(mail.multi.length > 0 || mail.selectedUid != null);
  let one = $derived(mail.multi.length <= 1 && mail.selectedUid != null);
  let envs = $derived(has ? mail.selectionUids().map((u) => mail.visible.find((m) => m.uid === u)).filter((m) => !!m) : []);
  let unread = $derived(envs.some((m) => !m.seen));
  let pinned = $derived(envs.some((m) => mail.tagOf(m)?.pin));

  function moreItems(): MenuItem[] {
    return [
      { label: "Salva come file .eml", icon: "download", disabled: !one, run: () => mail.saveEml() },
      { label: "Seleziona tutto", icon: "selectMode", hint: "⌘A", run: () => mail.selectAll() },
      { label: "Segna tutti come letti", icon: "mailOpen", run: () => mail.markAllRead() },
    ];
  }
</script>

{#snippet cmd(icon: IconName, label: string, run: () => void, disabled = false, keep = false)}
  <button class="cmd" class:keep {disabled} title={label} onclick={run}><Icon name={icon} size={17} /><span class="lbl">{label}</span></button>
{/snippet}

{#snippet drop(icon: IconName, label: string, items: () => MenuItem[], disabled = false, keep = false)}
  <button class="cmd" class:keep {disabled} title={label} aria-haspopup="menu" onclick={(e) => mail.menuAt(e, items())}>
    <Icon name={icon} size={17} /><span class="lbl">{label}</span><span class="caret"><Icon name="down" size={11} /></span>
  </button>
{/snippet}

{#snippet toggle(icon: IconName, label: string, on: boolean, run: () => void)}
  <button class="cmd keep" class:on aria-pressed={on} title={label} onclick={run}><Icon name={icon} size={17} /><span class="lbl">{label}</span></button>
{/snippet}

<div class="ribbon">
  <div class="tabs" role="tablist" aria-label="Barra dei comandi">
    <button role="tab" aria-selected={tab === "home"} onclick={() => (tab = "home")}>Home</button>
    <button role="tab" aria-selected={tab === "view"} onclick={() => (tab = "view")}>Visualizza</button>
  </div>
  <div class="bar" role="toolbar" aria-label={tab === "home" ? "Home" : "Visualizza"}>
    {#if tab === "home"}
      <button class="new" onclick={() => mail.startCompose()} title="Nuovo messaggio (C)"><Icon name="pen" size={16} /><span>Nuovo messaggio</span></button>
      <span class="div"></span>
      {@render cmd("trash", "Elimina", () => mail.trash(), !has, true)}
      {@render cmd("archive", "Archivia", () => mail.archive(), !has, true)}
      {@render drop("junk", "Segnala", reportItems, !has)}
      {@render cmd("broom", "Pulisci", () => mail.sweep(), !one)}
      {@render drop("folder", "Sposta in", moveItems, !has, true)}
      <span class="div"></span>
      {@render cmd("reply", "Rispondi", () => mail.reply("reply"), !one, true)}
      {@render cmd("replyAll", "Rispondi a tutti", () => mail.reply("replyAll"), !one)}
      {@render cmd("forward", "Inoltra", () => mail.reply("forward"), !one)}
      <span class="div"></span>
      {@render cmd(unread ? "mailOpen" : "mail", unread ? "Segna come letto" : "Segna come da leggere", () => mail.toggleSeen(), !has)}
      {@render drop("tag", "Categorizza", categoryItems, !has)}
      {@render drop("flag", "Contrassegna", flagItems, !has)}
      {@render cmd("pinned", pinned ? "Togli dall'alto" : "Aggiungi in alto", () => mail.togglePin(), !has)}
      {@render drop("clock", "Posticipa", snoozeItems, !has)}
      <span class="div"></span>
      {@render cmd("print", "Stampa", () => mail.print(), !one || !mail.message)}
      <button class="cmd" title="Altro" aria-label="Altro" aria-haspopup="menu" onclick={(e) => mail.menuAt(e, moreItems())}><Icon name="more" size={17} /></button>
    {:else}
      {@render toggle("all", "Conversazioni", mail.threaded, () => mail.setThreaded(!mail.threaded))}
      {@render toggle("inbox", "Posta evidenziata", mail.focusedOn, () => mail.setFocused(!mail.focusedOn))}
      {@render toggle("selectMode", "Caselle di selezione", mail.selectMode, () => {
        mail.selectMode = !mail.selectMode;
        if (!mail.selectMode) mail.multi = [];
      })}
      <span class="div"></span>
      {@render drop("filter", "Filtra e ordina", filterItems, false, true)}
    {/if}
  </div>
</div>

<style>
  .ribbon {
    grid-column: 2 / -1;
    grid-row: 2;
    margin: 0 8px 8px 0;
    border-radius: var(--r-md);
    background: var(--paper);
    box-shadow: inset 0 0 0 1px var(--rule);
    container: ribbon / inline-size;
  }
  .tabs {
    display: flex;
    gap: 4px;
    padding: 4px 8px 0;
  }
  .tabs button {
    position: relative;
    height: 30px;
    padding: 0 10px;
    font-size: var(--t-sm);
    font-weight: 550;
    color: var(--ink-2);
  }
  .tabs button:hover {
    color: var(--ink);
  }
  .tabs button[aria-selected="true"] {
    color: var(--ink);
    font-weight: 650;
  }
  .tabs button[aria-selected="true"]::after {
    content: "";
    position: absolute;
    left: 10px;
    right: 10px;
    bottom: 2px;
    height: 3px;
    border-radius: 2px;
    background: var(--cobalt);
  }

  .bar {
    display: flex;
    align-items: center;
    gap: 2px;
    min-height: 44px;
    padding: 2px 8px 6px;
    overflow: hidden;
  }
  .div {
    flex: none;
    width: 1px;
    height: 22px;
    margin: 0 6px;
    background: var(--rule);
  }

  .new {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 34px;
    padding: 0 14px 0 12px;
    border-radius: var(--r-sm);
    background: var(--cobalt);
    color: var(--on-deep);
    font-size: var(--t-sm);
    font-weight: 600;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.16), 0 1px 2px oklch(0.25 0 0 / 0.3);
    transition: background var(--dur-fast);
  }
  .new:hover {
    background: var(--cobalt-hi);
  }
  .new:active {
    transform: scale(0.96);
  }

  .cmd {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    height: 34px;
    padding: 0 8px;
    border-radius: var(--r-sm);
    color: var(--ink-2);
    font-size: var(--t-sm);
    white-space: nowrap;
    transition: background var(--dur-fast), color var(--dur-fast);
  }
  .cmd:hover:not(:disabled) {
    background: var(--paper-2);
    color: var(--ink);
  }
  .cmd:disabled {
    color: var(--ink-3);
    opacity: 0.55;
  }
  .cmd.on {
    background: var(--cobalt-wash);
    color: var(--cobalt-deep);
  }
  .caret {
    display: inline-flex;
    margin-left: -2px;
    color: var(--ink-3);
  }

  /* Come la barra di Outlook: con poco spazio restano le etichette dei comandi principali, poi solo le icone */
  @container ribbon (max-width: 1760px) {
    .cmd:not(.keep) .lbl {
      display: none;
    }
  }
  @container ribbon (max-width: 940px) {
    .cmd .lbl {
      display: none;
    }
  }
</style>
