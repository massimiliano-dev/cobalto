<script lang="ts">
  import { mail } from "./state.svelte";
  import Icon from "./Icon.svelte";
  import { displayName, initials, listDate, senderHue } from "./format";
  import type { Envelope } from "./api";
  import type { Thread } from "./threads";
  import { collapse } from "./motion";

  let query = $state("");
  let scroller: HTMLElement | undefined = $state();
  let sentinel: HTMLElement | undefined = $state();
  let searchTimer: ReturnType<typeof setTimeout>;

  // Nelle cartelle di invio mostriamo il destinatario, non il mittente
  let outgoing = $derived(["sent", "drafts"].includes(mail.currentFolder?.role ?? ""));

  $effect(() => {
    if (!sentinel || !scroller) return;
    const io = new IntersectionObserver((entries) => entries[0].isIntersecting && mail.loadMore(), {
      root: scroller,
      rootMargin: "400px",
    });
    io.observe(sentinel);
    return () => io.disconnect();
  });

  // Tiene in vista la riga selezionata quando si naviga con j/k
  $effect(() => {
    const uid = mail.selectedUid;
    if (uid == null || !scroller) return;
    scroller.querySelector(`[data-uid="${uid}"]`)?.scrollIntoView({ block: "nearest" });
  });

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

  function who(t: Thread) {
    const m = t.latest;
    if (outgoing) return m.to.length ? "A: " + m.to.map(displayName).join(", ") : "(nessun destinatario)";
    if (t.messages.length === 1) return displayName(m.from) || "(sconosciuto)";
    // Chi ha scritto nella conversazione, dal più recente; "tu" per i propri messaggi
    const me = mail.account?.email.toLowerCase();
    const names: string[] = [];
    for (const x of [...t.messages].reverse()) {
      const n = x.from.email.toLowerCase() === me ? "tu" : displayName(x.from).split(" ")[0];
      if (n && !names.includes(n)) names.push(n);
    }
    return names.length > 3 ? `${names.slice(0, 3).join(", ")} e altri` : names.join(", ");
  }

  const has = (t: Thread, uid: number | null) => t.messages.some((m: Envelope) => m.uid === uid);
  // L'avatar è di chi compare nella riga: il destinatario nelle cartelle di invio
  const face = (t: Thread) => (outgoing ? (t.latest.to[0] ?? t.latest.from) : t.latest.from);
</script>

<section class="list">
  <header data-tauri-drag-region>
    <label class="search">
      <Icon name="search" size={15} />
      <input
        id="search"
        type="search"
        placeholder="Cerca nella posta"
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
    <button class="icon-btn" class:spin={mail.syncing} onclick={() => mail.refresh()} title="Aggiorna" aria-label="Aggiorna">
      <Icon name="refresh" size={16} />
    </button>
  </header>
  {#if mail.searchResults}
    <p class="meta">{mail.searchResults.length} risultati per «{mail.query}»</p>
  {/if}

  <div class="scroll" bind:this={scroller}>
    {#if mail.listLoading && !mail.visible.length}
      {#each Array(9) as _, i (i)}
        <div class="row skel">
          <div class="skeleton" style="width:{40 + ((i * 23) % 35)}%;height:11px"></div>
          <div class="skeleton" style="width:{55 + ((i * 13) % 40)}%;height:10px;margin-top:9px"></div>
          <div class="skeleton" style="width:85%;height:9px;margin-top:7px"></div>
        </div>
      {/each}
    {:else if !mail.visible.length}
      <div class="empty">
        {#if mail.searchResults && mail.searching}
          <p class="empty-title">Cerco in tutta la cartella…</p>
        {:else if mail.searchResults}
          <p class="empty-title">Nessun risultato</p>
          <p>Prova con meno parole, oppure cerca un nome o un indirizzo.</p>
        {:else if mail.currentFolder?.role === "inbox"}
          <p class="empty-title">Tutto letto.</p>
          <p>Niente di nuovo in arrivo. Premi <kbd>C</kbd> per scrivere.</p>
        {:else}
          <p class="empty-title">Cartella vuota</p>
        {/if}
      </div>
    {/if}

    <!-- Cambio cartella: il blocco si ricrea e le righe arrivano in cascata, senza animare le uscite -->
    {#key `${mail.accountId}:${mail.folder}:${mail.searchResults ? mail.query : ""}`}
    {#each mail.rows as t, i (t.messages[0].uid)}
        {@const m = t.latest}
        {@const f = face(t)}
        <div
          in:collapse={{ enabled: mail.fresh.has(m.uid) }}
          out:collapse
          style:--i={Math.min(i, 12)}
          class="row"
          class:unread={t.unread > 0}
          class:selected={has(t, mail.selectedUid)}
          data-uid={m.uid}
          role="button"
          tabindex="-1"
          onclick={() => mail.open(m.uid)}
          onkeydown={(e) => e.key === "Enter" && mail.open(m.uid)}
        >
          <span class="avatar" style:--h={senderHue(f.email)} aria-hidden="true">{initials(f)}</span>
          <div class="text">
            <div class="line1">
              <span class="from">{who(t)}</span>
              {#if t.unread > 0}<span class="dot" aria-label="Da leggere"></span>{/if}
              {#if t.messages.length > 1}<span class="count" title="{t.messages.length} messaggi">{t.messages.length}</span>{/if}
              <span class="spacer"></span>
              {#if t.hasAttachments}<span class="glyph"><Icon name="clip" size={13} /></span>{/if}
              {#if m.answered}<span class="glyph" title="Risposto"><Icon name="reply" size={13} /></span>{/if}
              <time>{listDate(m.date)}</time>
            </div>
            <div class="subject">{m.subject || "(senza oggetto)"}</div>
            {#if m.preview}<div class="preview">{m.preview}</div>{/if}
          </div>

          <div class="quick">
            <button title="Archivia (E)" onclick={(e) => (e.stopPropagation(), mail.archive(m.uid))}><Icon name="archive" size={15} /></button>
            <button title="Elimina (#)" onclick={(e) => (e.stopPropagation(), mail.trash(m.uid))}><Icon name="trash" size={15} /></button>
            <button title={t.unread ? "Segna come letto (U)" : "Segna come da leggere (U)"} onclick={(e) => (e.stopPropagation(), mail.toggleSeen(m.uid))}>
              <Icon name={t.unread ? "mailOpen" : "mail"} size={15} />
            </button>
          </div>
          <button
            class="flag"
            class:on={t.flagged}
            title="Contrassegna (S)"
            onclick={(e) => (e.stopPropagation(), mail.toggleFlag(m.uid))}
          >
            {#key t.flagged}<span class="star"><Icon name="star" size={14} fill={t.flagged} /></span>{/key}
          </button>
        </div>
    {/each}
    {/key}

    <div bind:this={sentinel} class="sentinel">
      {#if mail.listLoading && mail.visible.length}<span class="dot-pulse"></span>{/if}
    </div>
  </div>
</section>

<style>
  .list {
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--paper);
    border-right: 1px solid var(--rule);
  }

  header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 44px 12px 10px;
    border-bottom: 1px solid var(--rule-soft);
  }
  :global(.shell:not(.mac)) header {
    padding-top: 14px;
  }
  .spin :global(svg) {
    animation: rot 0.9s linear infinite;
  }
  @keyframes rot {
    to {
      transform: rotate(360deg);
    }
  }
  .meta {
    margin: 0;
    padding: 8px 16px 0;
    font-size: var(--t-xs);
    font-weight: 600;
    color: var(--ink-3);
  }

  .search {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 32px;
    padding: 0 8px 0 10px;
    border-radius: var(--r-sm);
    background: var(--paper-2);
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

  .scroll {
    flex: 1;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .scroll {
    padding-top: 6px;
  }

  /* Righe come in Flectar: avatar, nome col punto dei non letti, oggetto e una riga di anteprima */
  .row {
    position: relative;
    display: flex;
    gap: 10px;
    margin: 0 6px 2px;
    padding: 9px 10px 10px;
    border-radius: var(--r-md);
    outline: none;
    transition: background var(--dur-fast);
    animation: settle var(--dur) var(--ease-ink) backwards;
    animation-delay: calc(var(--i) * 18ms);
  }
  .row:hover {
    background: var(--paper-2);
  }
  /* Selezione grigia, come in Flectar: il blu resta per i non letti */
  .row.selected {
    background: var(--paper-3);
  }

  .avatar {
    flex: none;
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    margin-top: 1px;
    border-radius: 50%;
    font-size: 0.7rem;
    font-weight: 700;
    color: oklch(0.32 0.14 var(--h));
    background: oklch(0.92 0.045 var(--h));
  }
  .text {
    flex: 1;
    min-width: 0;
  }

  .line1 {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .from {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--t-md);
    font-weight: 550;
    color: var(--ink-2);
  }
  .unread .from {
    font-weight: 680;
    color: var(--ink);
  }
  .dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--cobalt);
  }
  .spacer {
    flex: 1;
  }
  /* Quanti messaggi nella conversazione */
  .count {
    flex: none;
    min-width: 18px;
    height: 16px;
    padding: 0 5px;
    border-radius: 999px;
    font-size: 0.66rem;
    font-weight: 700;
    line-height: 16px;
    text-align: center;
    font-variant-numeric: tabular-nums;
    color: var(--ink-2);
    background: var(--paper-3);
  }
  .unread .count {
    color: var(--cobalt);
    background: var(--cobalt-wash);
  }
  .glyph {
    color: var(--ink-3);
    display: inline-flex;
  }
  time {
    flex: none;
    font-size: var(--t-xs);
    font-variant-numeric: tabular-nums;
    color: var(--ink-3);
  }
  .unread time {
    color: var(--cobalt);
    font-weight: 600;
  }
  .subject {
    margin-top: 1px;
    padding-right: 22px;
    font-size: var(--t-sm);
    font-weight: 550;
    color: var(--ink-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .unread .subject {
    color: var(--ink);
    font-weight: 650;
  }
  .preview {
    margin-top: 1px;
    padding-right: 22px;
    font-size: var(--t-sm);
    color: var(--ink-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .flag {
    position: absolute;
    right: 10px;
    top: 30px;
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    border-radius: 5px;
    color: var(--ink-3);
    opacity: 0;
    transition: opacity 0.12s, color 0.12s;
  }
  .flag.on {
    opacity: 1;
    color: var(--f-starred);
  }
  .flag.on .star {
    animation: stamp 0.32s var(--ease-ink);
  }
  .star {
    display: inline-flex;
  }
  .row:hover .flag {
    opacity: 1;
  }
  .flag:hover {
    color: var(--cobalt);
  }

  .quick {
    position: absolute;
    right: 8px;
    top: 6px;
    display: flex;
    gap: 2px;
    padding: 2px;
    border-radius: 8px;
    background: var(--paper);
    box-shadow: 0 0 0 1px var(--rule), 0 4px 12px -6px rgb(9 105 218 / 0.3);
    opacity: 0;
    transform: translateY(-2px);
    pointer-events: none;
    transition: opacity 0.12s, transform 0.15s var(--ease-out);
  }
  .row:hover .quick {
    opacity: 1;
    transform: none;
    pointer-events: auto;
  }
  .quick button {
    display: grid;
    place-items: center;
    width: 26px;
    height: 24px;
    border-radius: 6px;
    color: var(--ink-2);
  }
  .quick button:hover {
    background: var(--cobalt-mist);
    color: var(--cobalt);
  }

  .skel {
    padding-block: 16px;
  }

  .empty {
    padding: 56px 28px;
    color: var(--ink-3);
    font-size: var(--t-md);
    line-height: 1.5;
  }
  .empty-title {
    margin: 0 0 6px;
    font-size: var(--t-lg);
    font-weight: 650;
    color: var(--ink-2);
  }
  .empty p {
    margin: 0;
  }

  .sentinel {
    display: grid;
    place-items: center;
    height: 48px;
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
