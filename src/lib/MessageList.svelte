<script lang="ts">
  import { mail } from "./state.svelte";
  import Icon from "./Icon.svelte";
  import { dateGroup, displayName, dueLabel, initials, listDate, senderHue } from "./format";
  import type { Thread } from "./threads";
  import { collapse } from "./motion";
  import { folderLabel } from "./folders";
  import { CATEGORIES } from "./local.svelte";
  import { contextItems, filterItems, filterLabel } from "./commands";

  let scroller: HTMLElement | undefined = $state();
  let sentinel: HTMLElement | undefined = $state();

  // Nelle cartelle di invio mostriamo il destinatario, non il mittente
  let outgoing = $derived(["sent", "drafts"].includes(mail.currentFolder?.role ?? ""));
  let title = $derived(mail.searchResults ? "Risultati della ricerca" : mail.currentFolder ? folderLabel(mail.currentFolder) : mail.folder);
  // Da leggere nell'altra scheda, come l'avviso "Nuovi in Altra" di Outlook
  let otherUnread = $derived(mail.showsTabs ? mail.visible.filter((m) => !m.seen && mail.isOther(m) !== (mail.inboxTab === "other")).length : 0);
  let picking = $derived(mail.selectMode || mail.multi.length > 0);

  $effect(() => {
    if (!sentinel || !scroller) return;
    // Rifatto a ogni pagina e a fine sincronizzazione: se il fondo è ancora in vista carica la successiva
    void mail.messages.length, mail.syncing;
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

  // L'avatar è di chi compare nella riga: il destinatario nelle cartelle di invio
  const face = (t: Thread) => (outgoing ? (t.latest.to[0] ?? t.latest.from) : t.latest.from);

  // Gruppi come in Outlook: in cima quelli aggiunti in alto, poi per data (solo ordinando per data)
  function group(t: Thread): string | null {
    if (mail.rowTag(t).pin) return "In alto";
    return mail.sort.by === "date" ? dateGroup(t.latest.date) : null;
  }

  function contextMenu(e: MouseEvent, t: Thread) {
    e.preventDefault();
    if (!mail.isSelected(t)) {
      mail.multi = [];
      mail.open(t.latest.uid);
    }
    mail.openMenu(contextItems(), e.clientX, e.clientY);
  }

  function dragStart(e: DragEvent, t: Thread) {
    if (!e.dataTransfer || !mail.accountId) return;
    const uids = mail.dragUids(t);
    e.dataTransfer.setData("application/x-cobalto", JSON.stringify({ accountId: mail.accountId, folder: mail.folder, uids }));
    e.dataTransfer.effectAllowed = "move";
    // Al posto della riga intera, un'etichetta compatta come in Outlook
    const ghost = document.createElement("div");
    ghost.className = "drag-ghost";
    ghost.textContent = uids.length === 1 ? t.latest.subject || "(senza oggetto)" : `${uids.length} messaggi`;
    document.body.append(ghost);
    e.dataTransfer.setDragImage(ghost, 14, 14);
    setTimeout(() => ghost.remove());
  }

  const late = (due: number) => due < Date.now() - 86_400_000 / 2 && dueLabel(due) === "scaduto";
</script>

<section class="list">
  <header>
    <div class="title-row">
      <h2>{title}</h2>
      <span class="spacer"></span>
      <button
        class="icon-btn"
        class:on={mail.selectMode}
        aria-pressed={mail.selectMode}
        title="Seleziona"
        aria-label="Seleziona"
        onclick={() => {
          mail.selectMode = !mail.selectMode;
          if (!mail.selectMode) mail.multi = [];
        }}><Icon name="selectMode" size={16} /></button
      >
      <button class="icon-btn" class:on={mail.filter !== "all"} title="Filtra e ordina" aria-label="Filtra e ordina" aria-haspopup="menu" onclick={(e) => mail.menuAt(e, filterItems())}>
        <Icon name="filter" size={16} />
      </button>
      <button class="icon-btn" class:spin={mail.syncing} onclick={() => mail.refresh()} title="Aggiorna" aria-label="Aggiorna">
        <Icon name="refresh" size={16} />
      </button>
    </div>
    {#if mail.showsTabs}
      <div class="tabs" role="tablist" aria-label="Posta evidenziata">
        {#each [["focused", "Evidenziata"], ["other", "Altra"]] as [id, label] (id)}
          <button
            role="tab"
            aria-selected={mail.inboxTab === id}
            onclick={() => {
              mail.inboxTab = id as "focused" | "other";
              mail.multi = [];
            }}
          >
            {label}
            {#if mail.inboxTab !== id && otherUnread}<span class="tab-count">{otherUnread}</span>{/if}
          </button>
        {/each}
      </div>
    {/if}
    {#if mail.multi.length}
      <div class="meta selbar">
        <button class="all" onclick={() => (mail.multi.length === mail.rows.length ? (mail.multi = []) : mail.selectAll())}>
          <Icon name={mail.multi.length === mail.rows.length ? "checkCircle" : "circle"} size={17} />
          {mail.multi.length === 1 ? "1 selezionato" : `${mail.multi.length} selezionati`}
        </button>
        <span class="spacer"></span>
        <button class="link" onclick={() => mail.clearSelection()}>Annulla</button>
      </div>
    {:else if mail.searchResults}
      <p class="meta">{mail.searchResults.length} risultati per «{mail.query}»</p>
    {:else if mail.filter !== "all"}
      <p class="meta">
        Filtro: {filterLabel(mail.filter)}{#if mail.filtering}<span class="dot-pulse"></span>{/if}
        <span class="spacer"></span>
        <button class="link" onclick={() => mail.setFilter("all")}>Rimuovi</button>
      </p>
    {/if}
  </header>

  <div class="scroll" bind:this={scroller} role="listbox" aria-multiselectable="true" aria-label={title}>
    {#if mail.listLoading && !mail.visible.length}
      {#each Array(9) as _, i (i)}
        <div class="row skel">
          <div class="skeleton" style="width:{40 + ((i * 23) % 35)}%;height:11px"></div>
          <div class="skeleton" style="width:{55 + ((i * 13) % 40)}%;height:10px;margin-top:9px"></div>
          <div class="skeleton" style="width:85%;height:9px;margin-top:7px"></div>
        </div>
      {/each}
    {:else if !mail.rows.length}
      <div class="empty">
        {#if mail.searchResults && mail.searching}
          <p class="empty-title">Cerco in tutta la cartella…</p>
        {:else if mail.searchResults}
          <p class="empty-title">Nessun risultato</p>
          <p>Prova con meno parole, oppure cerca un nome o un indirizzo.</p>
        {:else if mail.filter !== "all"}
          <p class="empty-title">{mail.filtering ? "Cerco in tutta la cartella…" : "Nessun messaggio con questo filtro"}</p>
        {:else if mail.showsTabs && mail.inboxTab === "other"}
          <p class="empty-title">Niente in Altra.</p>
          <p>Qui finiscono newsletter e messaggi automatici.</p>
        {:else if mail.currentFolder?.role === "inbox"}
          <p class="empty-title">Tutto letto.</p>
          <p>Niente di nuovo in arrivo. Premi <kbd>C</kbd> per scrivere.</p>
        {:else}
          <p class="empty-title">Cartella vuota</p>
        {/if}
      </div>
    {/if}

    <!-- Cambio cartella: il blocco si ricrea e le righe arrivano in cascata, senza animare le uscite -->
    {#key `${mail.accountId}:${mail.folder}:${mail.searchResults ? mail.query : ""}:${mail.inboxTab}:${mail.filter}`}
      {#each mail.rows as t, i (t.messages[0].uid)}
        {@const m = t.latest}
        {@const f = face(t)}
        {@const tag = mail.rowTag(t)}
        {@const g = group(t)}
        {@const selected = mail.isSelected(t)}
        {#if g && (i === 0 || g !== group(mail.rows[i - 1]))}
          <div class="group">{g}</div>
        {/if}
        <div
          in:collapse={{ enabled: mail.fresh.has(m.uid) }}
          out:collapse
          style:--i={Math.min(i, 12)}
          class="row"
          class:unread={t.unread > 0}
          class:selected
          class:picking
          data-uid={m.uid}
          role="option"
          aria-selected={selected}
          tabindex="-1"
          draggable="true"
          ondragstart={(e) => dragStart(e, t)}
          oncontextmenu={(e) => contextMenu(e, t)}
          onclick={(e) => mail.click(t, e)}
          onkeydown={(e) => e.key === "Enter" && mail.open(m.uid)}
        >
          <button
            class="pick"
            aria-label={selected && picking ? "Togli dalla selezione" : "Seleziona"}
            onclick={(e) => {
              e.stopPropagation();
              mail.check(m.uid);
            }}
          >
            <span class="avatar" style:--h={senderHue(f.email)} aria-hidden="true">{initials(f)}</span>
            <span class="box" class:on={selected && picking}><Icon name={selected && picking ? "checkCircle" : "circle"} size={20} /></span>
          </button>
          <div class="text">
            <div class="line1">
              <span class="from">{who(t)}</span>
              {#if t.messages.length > 1}<span class="count" title="{t.messages.length} messaggi">{t.messages.length}</span>{/if}
              <span class="spacer"></span>
              <span class="marks">
                {#if m.important}<span class="glyph imp" title="Priorità alta"><Icon name="bang" size={13} /></span>{/if}
                {#if t.hasAttachments}<span class="glyph" title="Allegati"><Icon name="clip" size={13} /></span>{/if}
                {#if tag.pin}<span class="glyph pin" title="In alto"><Icon name="pinned" size={13} /></span>{/if}
                {#if tag.done}<span class="glyph done" title="Completato"><Icon name="check" size={13} /></span>{/if}
                {#if t.flagged}<span class="glyph flag" title="Contrassegnato"><Icon name="flag" size={13} fill /></span>{/if}
              </span>
            </div>
            <div class="line2">
              <span class="subject">{m.subject || "(senza oggetto)"}</span>
              {#if m.answered}<span class="glyph" title="Risposto"><Icon name="reply" size={12} /></span>{/if}
              <time>{listDate(m.date)}</time>
            </div>
            {#if m.preview}<div class="preview">{m.preview}</div>{/if}
            {#if tag.cats.length || tag.due}
              <div class="chips">
                {#each tag.cats as c (c)}<span class="chip" style:--c={CATEGORIES[c].color}>{CATEGORIES[c].name}</span>{/each}
                {#if tag.due}<span class="chip due" class:late={late(tag.due)}>Scadenza: {dueLabel(tag.due)}</span>{/if}
              </div>
            {/if}
          </div>

          <div class="quick">
            <button title="Elimina (#)" aria-label="Elimina" onclick={(e) => (e.stopPropagation(), mail.trash(m.uid))}><Icon name="trash" size={15} /></button>
            <button title={t.unread ? "Segna come letto (U)" : "Segna come da leggere (U)"} aria-label={t.unread ? "Segna come letto" : "Segna come da leggere"} onclick={(e) => (e.stopPropagation(), mail.toggleSeen(m.uid))}>
              <Icon name={t.unread ? "mailOpen" : "mail"} size={15} />
            </button>
            <button class:on={t.flagged} title="Contrassegna (S)" aria-label="Contrassegna" onclick={(e) => (e.stopPropagation(), mail.toggleFlag(m.uid))}>
              <Icon name="flag" size={15} fill={t.flagged} />
            </button>
            <button class:on={tag.pin} title={tag.pin ? "Togli dall'alto" : "Aggiungi in alto"} aria-label="Aggiungi in alto" onclick={(e) => (e.stopPropagation(), mail.togglePin(m.uid))}>
              <Icon name="pinned" size={15} />
            </button>
          </div>
        </div>
      {/each}
    {/key}

    <div bind:this={sentinel} class="sentinel">
      {#if mail.listLoading && mail.visible.length}<span class="dot-pulse"></span>{/if}
    </div>
  </div>
</section>

<style>
  /* Elenco messaggi come in Outlook: un riquadro bianco sul fondo grigio */
  .list {
    grid-column: 3;
    grid-row: 3;
    display: flex;
    flex-direction: column;
    min-height: 0;
    margin: 0 8px 8px 0;
    border-radius: var(--r-md);
    background: var(--paper);
    box-shadow: inset 0 0 0 1px var(--rule);
    overflow: hidden;
  }

  header {
    flex: none;
    border-bottom: 1px solid var(--rule-soft);
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 10px 8px 6px 16px;
  }
  h2 {
    min-width: 0;
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--t-lg);
    font-weight: 650;
  }
  .icon-btn.on {
    color: var(--cobalt);
    background: var(--cobalt-mist);
  }
  .spin :global(svg) {
    animation: rot 0.9s linear infinite;
  }
  @keyframes rot {
    to {
      transform: rotate(360deg);
    }
  }
  .spacer {
    flex: 1;
  }

  .tabs {
    display: flex;
    gap: 2px;
    padding: 0 10px;
  }
  .tabs button {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    height: 34px;
    padding: 0 8px;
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
    left: 8px;
    right: 8px;
    bottom: 0;
    height: 3px;
    border-radius: 2px 2px 0 0;
    background: var(--cobalt);
  }
  .tab-count {
    min-width: 18px;
    height: 16px;
    padding: 0 5px;
    border-radius: 999px;
    font-size: 0.66rem;
    font-weight: 700;
    line-height: 16px;
    text-align: center;
    color: var(--cobalt-deep);
    background: var(--on-deep-3);
  }

  .meta {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 6px 12px 8px 16px;
    font-size: var(--t-xs);
    font-weight: 600;
    color: var(--ink-3);
  }
  .meta .link,
  .meta .all {
    font-weight: 650;
    color: var(--cobalt);
  }
  .meta .all {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-left: -2px;
    color: var(--ink-2);
  }
  .meta .link:hover {
    text-decoration: underline;
  }

  .scroll {
    flex: 1;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .group {
    position: sticky;
    top: 0;
    z-index: 2;
    padding: 10px 16px 6px;
    font-size: var(--t-xs);
    font-weight: 650;
    color: var(--ink-2);
    background: var(--paper);
  }

  /* Riga di Outlook: casella al posto dell'avatar, mittente, oggetto con l'ora, anteprima, categorie */
  .row {
    position: relative;
    display: flex;
    gap: 10px;
    padding: 9px 12px 10px 10px;
    border-bottom: 1px solid var(--rule-soft);
    outline: none;
    transition: background var(--dur-fast);
    animation: settle var(--dur) var(--ease-ink) backwards;
    animation-delay: calc(var(--i) * 18ms);
  }
  .row:hover {
    background: var(--paper-2);
  }
  .row.selected {
    background: var(--paper-3);
  }
  /* Da leggere: la barra blu a sinistra di Outlook */
  .row.unread::before {
    content: "";
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 3px;
    background: var(--cobalt);
  }

  .pick {
    position: relative;
    flex: none;
    width: 32px;
    height: 32px;
    margin-top: 1px;
    border-radius: 50%;
  }
  .avatar,
  .box {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    border-radius: 50%;
    transition: opacity var(--dur-fast);
  }
  .avatar {
    font-size: 0.7rem;
    font-weight: 700;
    color: oklch(0.32 0.14 var(--h));
    background: oklch(0.92 0.045 var(--h));
  }
  .box {
    opacity: 0;
    color: var(--ink-3);
    background: var(--paper);
  }
  .box.on {
    color: var(--cobalt);
  }
  .row:hover .box,
  .row.picking .box {
    opacity: 1;
  }
  .row:hover .avatar,
  .row.picking .avatar {
    opacity: 0;
  }

  .text {
    flex: 1;
    min-width: 0;
  }
  .line1,
  .line2 {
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
  .marks {
    display: flex;
    gap: 4px;
  }
  .glyph {
    display: inline-flex;
    color: var(--ink-3);
  }
  .glyph.imp {
    color: var(--f-trash);
  }
  .glyph.flag {
    color: var(--f-starred);
  }
  .glyph.pin {
    color: var(--cobalt);
  }
  .glyph.done {
    color: var(--f-folder);
  }
  .subject {
    flex: 1;
    min-width: 0;
    margin-top: 1px;
    font-size: var(--t-sm);
    font-weight: 550;
    color: var(--ink-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Oggetto in blu e grassetto finché non lo leggi, come in Outlook */
  .unread .subject {
    color: var(--cobalt);
    font-weight: 650;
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
  .preview {
    margin-top: 1px;
    font-size: var(--t-sm);
    color: var(--ink-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 5px;
  }
  .chip {
    height: 18px;
    padding: 0 7px;
    border-radius: 4px;
    font-size: 0.68rem;
    font-weight: 650;
    line-height: 18px;
    color: color-mix(in oklch, var(--c) 70%, black);
    background: color-mix(in oklch, var(--c) 16%, white);
  }
  .chip.due {
    color: var(--ink-2);
    background: var(--paper-3);
  }
  .chip.due.late {
    color: var(--f-trash);
    background: color-mix(in oklch, var(--f-trash) 12%, white);
  }

  .quick {
    position: absolute;
    right: 10px;
    top: 6px;
    display: flex;
    gap: 2px;
    padding: 2px;
    border-radius: 8px;
    background: var(--paper);
    box-shadow: 0 0 0 1px var(--rule), 0 4px 12px -6px oklch(0.22 0 0 / 0.25);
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
  .quick button.on {
    color: var(--f-starred);
  }

  .skel {
    display: block;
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
