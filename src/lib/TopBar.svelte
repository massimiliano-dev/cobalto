<script lang="ts">
  import { mail } from "./state.svelte";
  import Icon from "./Icon.svelte";

  let query = $state("");
  let searchTimer: ReturnType<typeof setTimeout>;

  $effect(() => {
    if (!mail.searchResults && !mail.query) query = "";
  });

  function onSearchInput() {
    clearTimeout(searchTimer);
    if (!query.trim()) {
      mail.clearSearch();
      return;
    }
    mail.searchLocal(query);
    searchTimer = setTimeout(() => mail.search(query), 380);
  }
</script>

<!-- Barra in alto come in Outlook: nome dell'app, ricerca al centro, strumenti a destra -->
<header class="topbar" data-tauri-drag-region>
  <span class="brand" data-tauri-drag-region>Cobalto</span>
  {#if mail.view === "mail"}
    <label class="search">
      <Icon name="search" size={15} />
      <input
        id="search"
        type="search"
        placeholder="Cerca nella posta"
        autocomplete="off"
        bind:value={query}
        oninput={onSearchInput}
        onkeydown={(e) => {
          if (e.key === "Enter") {
            clearTimeout(searchTimer);
            mail.search(query);
          }
          if (e.key === "Escape") {
            query = "";
            mail.clearSearch();
            (e.target as HTMLElement).blur();
          }
        }}
      />
      {#if mail.searching}<span class="dot-pulse"></span>{:else}<kbd>/</kbd>{/if}
    </label>
  {:else}
    <span data-tauri-drag-region></span>
  {/if}
  <div class="tools" data-tauri-drag-region>
    <button class="icon-btn" onclick={() => (mail.showPalette = true)} title="Comandi (⌘K)" aria-label="Comandi"><Icon name="command" size={17} /></button>
    <button class="icon-btn" onclick={() => (mail.showSettings = true)} title="Impostazioni" aria-label="Impostazioni"><Icon name="settings" size={17} /></button>
  </div>
</header>

<style>
  .topbar {
    grid-column: 1 / -1;
    grid-row: 1;
    display: grid;
    grid-template-columns: var(--left) minmax(0, 620px) 1fr;
    align-items: center;
    height: 48px;
    padding-right: 10px;
  }
  .brand {
    padding-left: 18px;
    font-size: var(--t-md);
    font-weight: 650;
    color: var(--ink);
  }
  /* Su macOS i semafori della finestra stanno qui */
  :global(.shell.mac) .brand {
    padding-left: 84px;
  }

  .search {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 32px;
    padding: 0 8px 0 10px;
    border-radius: var(--r-sm);
    background: var(--paper);
    color: var(--ink-3);
    box-shadow: inset 0 0 0 1px var(--rule);
    transition: box-shadow 0.15s;
  }
  .search:focus-within {
    box-shadow: inset 0 0 0 1px var(--cobalt), 0 0 0 3px rgb(9 105 218 / 0.12);
    color: var(--cobalt);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: 0;
    background: none;
    font-size: var(--t-md);
    color: var(--ink);
  }
  .search input::placeholder {
    color: var(--ink-3);
  }
  .search input::-webkit-search-cancel-button {
    display: none;
  }

  .tools {
    display: flex;
    justify-content: flex-end;
    gap: 2px;
  }

  .dot-pulse {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--cobalt);
    animation: pulse 1s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.25;
      transform: scale(0.7);
    }
  }
</style>
