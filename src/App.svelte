<script lang="ts">
  import { onMount } from "svelte";
  import { mail } from "./lib/state.svelte";
  import Sidebar from "./lib/Sidebar.svelte";
  import MessageList from "./lib/MessageList.svelte";
  import Reader from "./lib/Reader.svelte";
  import Composer from "./lib/Composer.svelte";
  import AccountSetup from "./lib/AccountSetup.svelte";
  import Settings from "./lib/Settings.svelte";
  import Palette from "./lib/Palette.svelte";
  import Toasts from "./lib/Toasts.svelte";
  import Assistant from "./lib/Assistant.svelte";
  import CalendarView from "./lib/CalendarView.svelte";
  import TopBar from "./lib/TopBar.svelte";
  import Ribbon from "./lib/Ribbon.svelte";
  import Menu from "./lib/Menu.svelte";
  import Confirm from "./lib/Confirm.svelte";
  import { cal } from "./lib/calendar.svelte";

  const isMac = navigator.userAgent.includes("Mac");

  onMount(() => {
    mail.init();
  });

  function typing(e: KeyboardEvent) {
    const t = e.target as HTMLElement;
    return t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName);
  }

  // Scorciatoie da tastiera, in stile Gmail/Superhuman
  function onKey(e: KeyboardEvent) {
    const mod = e.metaKey || e.ctrlKey;
    // Menu e conferme gestiscono da soli i tasti
    if (mail.menu || mail.confirm) {
      if (e.key === "Escape") mail.menu = mail.confirm = null;
      return;
    }
    if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      mail.showPalette = !mail.showPalette;
      return;
    }
    if (mod && (e.key === "1" || e.key === "2")) {
      e.preventDefault();
      mail.view = e.key === "1" ? "mail" : "calendar";
      return;
    }
    if (mod && e.key.toLowerCase() === "j") {
      e.preventDefault();
      mail.showAssistant = !mail.showAssistant;
      return;
    }
    if (mod && e.key.toLowerCase() === "n") {
      e.preventDefault();
      mail.startCompose();
      return;
    }
    if (mod && e.key === "Enter" && mail.compose) {
      e.preventDefault();
      mail.send();
      return;
    }
    if (e.key === "Escape") {
      if (mail.showPalette) mail.showPalette = false;
      else if (mail.multi.length) mail.clearSelection();
      else if (mail.view === "calendar" && cal.selected) cal.selected = null;
      else if (mail.showAssistant && !mail.compose) mail.showAssistant = false;
      else if (mail.showSettings) mail.showSettings = false;
      else if (mail.showSetup && mail.accounts.length) mail.showSetup = false;
      else if (mail.searchResults) mail.clearSearch();
      return;
    }
    if (mod && e.key.toLowerCase() === "a" && !typing(e) && mail.view === "mail" && !mail.compose) {
      e.preventDefault();
      mail.selectAll();
      return;
    }
    if (typing(e) || mod || e.altKey || mail.compose || mail.showPalette || mail.showSetup || mail.showSettings) return;
    if (e.key === "?") {
      e.preventDefault();
      mail.showAssistant = true;
      return;
    }

    if (mail.view === "calendar") {
      const calKeys: Record<string, () => void> = {
        t: () => cal.today(),
        ArrowLeft: () => cal.go(-1),
        ArrowRight: () => cal.go(1),
        k: () => cal.go(-1),
        j: () => cal.go(1),
        c: () => mail.startCompose(),
      };
      const runCal = calKeys[e.key];
      if (runCal) {
        e.preventDefault();
        runCal();
      }
      return;
    }

    const m = mail.message;
    const actions: Record<string, () => void> = {
      j: () => mail.move(1),
      ArrowDown: () => mail.move(1),
      k: () => mail.move(-1),
      ArrowUp: () => mail.move(-1),
      c: () => mail.startCompose(),
      r: () => mail.reply("reply"),
      a: () => mail.reply("replyAll"),
      f: () => mail.reply("forward"),
      e: () => mail.archive(),
      "#": () => mail.trash(),
      Delete: () => mail.trash(),
      Backspace: () => mail.trash(),
      s: () => mail.toggleFlag(),
      u: () => mail.toggleSeen(),
      "/": () => document.getElementById("search")?.focus(),
    };
    const run = actions[e.key];
    if (run) {
      e.preventDefault();
      run();
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="shell" class:mac={isMac}>
  {#if mail.ready && !mail.accounts.length}
    <AccountSetup welcome />
  {:else}
    <TopBar />
    <Sidebar />
    {#if mail.view === "calendar"}
      <CalendarView />
    {:else}
      <Ribbon />
      <MessageList />
      <Reader />
    {/if}
    {#if mail.showAssistant}
      <Assistant />
    {/if}
    {#if mail.compose}
      {#key mail.compose.key}
        <Composer />
      {/key}
    {/if}
    {#if mail.showSetup}
      <AccountSetup />
    {/if}
  {/if}
  {#if mail.showSettings}
    <Settings />
  {/if}
  {#if mail.showPalette}
    <Palette />
  {/if}
  {#if mail.menu}
    <Menu items={mail.menu.items} x={mail.menu.x} y={mail.menu.y} flipY={mail.menu.flipY} onclose={() => (mail.menu = null)} />
  {/if}
  {#if mail.confirm}
    <Confirm confirm={mail.confirm} />
  {/if}
  <Toasts />
</div>

<style>
  /* Disposizione di Outlook: barra in alto, colonna delle app, cartelle, elenco e lettura su fondo grigio */
  .shell {
    position: relative;
    display: grid;
    --left: 284px;
    grid-template-columns: 52px calc(var(--left) - 52px) minmax(320px, 420px) minmax(0, 1fr);
    grid-template-rows: auto auto minmax(0, 1fr);
    height: 100vh;
    background: var(--paper-2);
  }

  @media (max-width: 1100px) {
    .shell {
      --left: 262px;
      grid-template-columns: 52px calc(var(--left) - 52px) minmax(290px, 340px) minmax(0, 1fr);
    }
  }
</style>
