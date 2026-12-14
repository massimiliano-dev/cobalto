<script lang="ts">
  import { mail } from "./state.svelte";
  import Icon from "./Icon.svelte";
  import { folderLabel, roleColor, roleIcon } from "./folders";
  import { initials, when } from "./format";
  import type { Folder } from "./api";
  import CalendarSide from "./CalendarSide.svelte";
  import NextMeeting from "./NextMeeting.svelte";

  let system = $derived(mail.currentFolders.filter((f) => f.role));
  let custom = $derived(mail.currentFolders.filter((f) => !f.role));
  // Ogni account seguito dalle sue caselle condivise
  let ordered = $derived(
    mail.accounts.filter((a) => !a.sharedOf).flatMap((a) => [a, ...mail.accounts.filter((x) => x.sharedOf === a.id)]),
  );
  let nav: HTMLElement | undefined = $state();
  // Un solo evidenziatore che scorre tra le cartelle, invece di uno sfondo che salta
  let mark = $state<{ y: number; h: number } | null>(null);

  $effect(() => {
    void mail.folder;
    void mail.accountId;
    void mail.currentFolders.length;
    const el = nav?.querySelector<HTMLElement>(`[data-path="${CSS.escape(mail.folder)}"]`);
    mark = el ? { y: el.offsetTop, h: el.offsetHeight } : null;
  });

  function addAccount() {
    mail.editAccount = null;
    mail.showSetup = true;
  }

  // Trascinare messaggi su una cartella li sposta, come in Outlook
  let dropPath = $state<string | null>(null);
  const DRAG = "application/x-cobalto";

  function dragOver(e: DragEvent, f: Folder) {
    if (!e.dataTransfer?.types.includes(DRAG) || f.path === mail.folder) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    dropPath = f.path;
  }

  function drop(e: DragEvent, f: Folder) {
    dropPath = null;
    const raw = e.dataTransfer?.getData(DRAG);
    if (!raw) return;
    e.preventDefault();
    const data: { accountId: string; folder: string; uids: number[] } = JSON.parse(raw);
    if (data.accountId === mail.accountId && data.folder === mail.folder) mail.moveTo(f.path, data.uids);
  }

  function folderMenu(e: MouseEvent, f: Folder) {
    e.preventDefault();
    mail.openMenu([{ label: "Segna tutti come letti", icon: "mailOpen", disabled: !f.unseen, run: () => mail.markAllRead(f.path) }], e.clientX, e.clientY);
  }

  function scheduledMenu(e: MouseEvent) {
    mail.menuAt(
      e,
      mail.scheduled.map((i) => ({
        label: `${i.draft.subject || "(senza oggetto)"} · ${i.error ? "non inviato" : when(i.at)}`,
        icon: i.error ? "junk" : "clock",
        items: [
          { label: i.error ? "Riprova ora" : "Invia ora", icon: "send", run: () => mail.sendNow(i.id) },
          { label: "Modifica", icon: "pen", run: () => mail.editScheduled(i.id) },
        ],
      })),
    );
  }
</script>

<aside class="sidebar">
  <nav class="rail" aria-label="Sezioni">
    <button class="rail-btn" class:on={mail.view === "mail"} onclick={() => (mail.view = "mail")} title="Posta (⌘1)" aria-label="Posta">
      <Icon name="mail" size={18} />
    </button>
    <button class="rail-btn" class:on={mail.view === "calendar"} onclick={() => (mail.view = "calendar")} title="Calendario (⌘2)" aria-label="Calendario">
      <Icon name="calendar" size={18} />
    </button>
    <button class="rail-btn" class:on={mail.showAssistant} onclick={() => (mail.showAssistant = !mail.showAssistant)} title="Assistente (⌘J)" aria-label="Assistente">
      <Icon name="spark" size={18} />
    </button>
  </nav>

  <div class="panel" class:tall={mail.view === "calendar"}>

    {#if mail.view === "calendar"}
      <div class="folders">
        <CalendarSide />
      </div>
    {:else}
      <nav class="folders" bind:this={nav}>
        {#if mark}
          <span class="mark" style:transform="translateY({mark.y}px)" style:height="{mark.h}px" aria-hidden="true"></span>
        {/if}
        <div class="section">
          <span>Account</span>
          <button class="section-add" onclick={addAccount} title="Aggiungi account" aria-label="Aggiungi account"><Icon name="plus" size={14} /></button>
        </div>
        {#each ordered as a (a.id)}
          {@const open = a.id === mail.accountId}
          <button class="acct" class:open class:shared={!!a.sharedOf} aria-expanded={open} onclick={() => mail.selectAccount(a.id)}>
            <span class="caret"><Icon name="chevron" size={12} /></span>
            <span class="avatar">{initials({ name: a.name, email: a.email })}</span>
            <span class="who">
              <strong>{a.name || a.email}{#if a.sharedOf}<em>condivisa</em>{/if}</strong>
              <small>{a.email}</small>
            </span>
            {#if !open && mail.unreadFor(a.id) > 0}<span class="count">{mail.unreadFor(a.id)}</span>{/if}
          </button>
          {#if open}
            {#if !mail.currentFolders.length}
              {#each [0, 1, 2, 3, 4] as i (i)}
                <div class="folder-skel" style:width="{50 + ((i * 17) % 30)}%"></div>
              {/each}
            {/if}
            {#each system as f (f.path)}
              <button
                class="folder"
                data-path={f.path}
                class:active={f.path === mail.folder}
                class:drop={dropPath === f.path}
                onclick={() => mail.selectFolder(f.path)}
                oncontextmenu={(e) => folderMenu(e, f)}
                ondragover={(e) => dragOver(e, f)}
                ondragleave={() => (dropPath = null)}
                ondrop={(e) => drop(e, f)}
              >
                <span class="ico" style:color={roleColor[f.role]}><Icon name={roleIcon[f.role] ?? "folder"} size={16} /></span>
                <span class="label">{folderLabel(f)}</span>
                {#if f.unseen}<span class="count" class:hot={f.role === "inbox"}>{f.unseen > 999 ? "999+" : f.unseen}</span>{/if}
              </button>
            {/each}
            {#each custom as f (f.path)}
              <button
                class="folder custom"
                data-path={f.path}
                class:active={f.path === mail.folder}
                class:drop={dropPath === f.path}
                style:padding-left="{30 + Math.min(f.depth, 4) * 14}px"
                onclick={() => mail.selectFolder(f.path)}
                oncontextmenu={(e) => folderMenu(e, f)}
                ondragover={(e) => dragOver(e, f)}
                ondragleave={() => (dropPath = null)}
                ondrop={(e) => drop(e, f)}
              >
                <span class="ico"><Icon name="folder" size={15} /></span>
                <span class="label">{f.name}</span>
                {#if f.unseen}<span class="count">{f.unseen}</span>{/if}
              </button>
            {/each}
          {/if}
        {/each}
        {#if mail.scheduled.length}
          <button class="folder outbox" aria-haspopup="menu" onclick={scheduledMenu}>
            <span class="ico"><Icon name="clock" size={16} /></span>
            <span class="label">Invio programmato</span>
            <span class="count" class:err={mail.scheduled.some((i) => i.error)}>{mail.scheduled.length}</span>
          </button>
        {/if}
      </nav>
    {/if}

    <NextMeeting />
  </div>
</aside>

<style>
  /* Colonna delle app e riquadro delle cartelle stanno direttamente nella griglia della finestra */
  .sidebar {
    display: contents;
  }

  /* Colonna delle sezioni, come in Flectar: icone sole, la sezione attiva su un fondo blu chiaro */
  .rail {
    grid-column: 1;
    grid-row: 2 / -1;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding-bottom: 12px;
  }
  .rail-btn {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: var(--r-md);
    color: var(--ink-3);
    transition: background var(--dur-fast), color var(--dur-fast);
  }
  .rail-btn:hover {
    background: var(--paper-2);
    color: var(--ink);
  }
  .rail-btn.on {
    background: var(--cobalt);
    color: var(--on-deep);
  }

  .panel {
    grid-column: 2;
    grid-row: 3;
    display: flex;
    flex-direction: column;
    min-height: 0;
    padding: 0 10px 10px 2px;
  }
  .panel.tall {
    grid-row: 2 / -1;
  }

  .folders {
    position: relative;
    flex: 1;
    overflow-y: auto;
    margin: 0 -4px;
    padding: 0 4px 8px;
  }
  .mark {
    position: absolute;
    top: 0;
    left: 4px;
    right: 4px;
    border-radius: var(--r-sm);
    background: var(--cobalt-wash);
    transition:
      transform var(--dur-slow) var(--ease-ink),
      height var(--dur) var(--ease-ink);
    pointer-events: none;
  }

  .section {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin: 2px 4px 4px 8px;
    font-size: 0.68rem;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--ink-3);
  }
  .section-add {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    color: var(--ink-3);
  }
  .section-add:hover {
    background: var(--paper-2);
    color: var(--cobalt);
  }

  .acct {
    position: relative;
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 5px 8px 5px 2px;
    border-radius: var(--r-sm);
    text-align: left;
    transition: background var(--dur-fast);
  }
  .acct:hover {
    background: var(--paper-2);
  }
  .acct.shared {
    padding-left: 14px;
  }
  .caret {
    display: inline-flex;
    color: var(--ink-3);
    transition: transform var(--dur) var(--ease-out);
  }
  .acct.open .caret {
    transform: rotate(90deg);
  }
  .avatar {
    flex: none;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    font-size: 0.6rem;
    font-weight: 700;
    color: var(--on-deep);
    background: var(--cobalt);
  }
  .shared .avatar {
    color: var(--cobalt);
    background: var(--cobalt-wash);
  }
  .who {
    display: grid;
    flex: 1;
    min-width: 0;
  }
  .who strong,
  .who small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .who strong {
    font-size: var(--t-sm);
    font-weight: 600;
    color: var(--ink);
  }
  .who em {
    margin-left: 6px;
    font-style: normal;
    font-size: 0.66rem;
    font-weight: 650;
    color: var(--ink-3);
  }
  .who small {
    font-size: var(--t-xs);
    color: var(--ink-3);
  }

  .folder {
    position: relative;
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    height: 30px;
    padding: 0 8px 0 30px;
    border-radius: var(--r-sm);
    font-size: var(--t-sm);
    color: var(--ink-2);
    transition: background 0.12s, color 0.12s;
  }
  .folder:hover {
    background: var(--paper-2);
    color: var(--ink);
  }
  .folder.active,
  .folder.active:hover {
    background: none;
    color: var(--ink);
    font-weight: 600;
  }
  .ico {
    display: inline-flex;
    color: var(--cobalt);
  }
  .custom .ico {
    color: var(--f-folder);
  }
  .folder .label {
    flex: 1;
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .count {
    min-width: 20px;
    height: 18px;
    padding: 0 6px;
    border-radius: 999px;
    font-size: 0.68rem;
    font-weight: 650;
    line-height: 18px;
    text-align: center;
    font-variant-numeric: tabular-nums;
    color: var(--ink-2);
    background: var(--paper-2);
  }
  .count.hot,
  .folder.active .count {
    color: var(--cobalt-deep);
    background: var(--on-deep-3);
  }
  .folder.drop {
    background: var(--cobalt-wash);
    box-shadow: inset 0 0 0 1.5px var(--cobalt);
    color: var(--ink);
  }
  .outbox {
    margin-top: 10px;
    padding-left: 10px;
  }
  .outbox .ico {
    color: var(--ink-2);
  }
  .count.err {
    color: var(--f-trash);
  }
  .folder-skel {
    height: 10px;
    margin: 12px 8px 12px 30px;
    border-radius: 4px;
    background: var(--paper-2);
  }
</style>
