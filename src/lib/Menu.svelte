<script lang="ts" module>
  import type { IconName } from "./Icon.svelte";

  export interface MenuItem {
    label?: string;
    icon?: IconName;
    /** Pallino colorato al posto dell'icona (categorie) */
    color?: string;
    hint?: string;
    checked?: boolean;
    disabled?: boolean;
    danger?: boolean;
    run?: () => void;
    items?: MenuItem[];
    /** Chiede data e ora, poi chiama questa funzione (ms) */
    pick?: (ms: number) => void;
    sep?: boolean;
    heading?: string;
  }
</script>

<script lang="ts">
  import Icon from "./Icon.svelte";
  import Self from "./Menu.svelte";
  import { dayAt } from "./format";

  let {
    items,
    x,
    y,
    flipX,
    flipY,
    sub = false,
    onclose,
    ondone = onclose,
  }: {
    items: MenuItem[];
    x: number;
    y: number;
    /** Sottomenu: se a destra non c'è posto si apre a sinistra di questo punto */
    flipX?: number;
    /** Se sotto non c'è posto si apre sopra questo punto */
    flipY?: number;
    sub?: boolean;
    onclose: () => void;
    ondone?: () => void;
  } = $props();

  let el: HTMLElement | undefined = $state();
  let left = $state(0);
  let top = $state(0);
  let openSub = $state<{ i: number; x: number; y: number; flipX: number } | null>(null);
  let picking = $state<MenuItem | null>(null);
  let pickValue = $state(localValue(dayAt(1, 8)));

  function localValue(ms: number) {
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
  }

  // Dentro la finestra: se non c'è posto si apre verso l'alto o verso sinistra
  $effect(() => {
    void picking;
    if (!el) return;
    const r = el.getBoundingClientRect();
    left = x + r.width > innerWidth - 8 ? (flipX !== undefined ? flipX - r.width : innerWidth - r.width - 8) : x;
    top = y + r.height > innerHeight - 8 ? Math.max(8, flipY !== undefined ? flipY - r.height : innerHeight - r.height - 8) : y;
    left = Math.max(8, left);
  });

  $effect(() => {
    el?.querySelector<HTMLElement>("[role^=menuitem]:not(:disabled), input")?.focus({ preventScroll: true });
  });

  // Il menu principale si chiude cliccando fuori, con Esc o se la finestra perde il fuoco
  $effect(() => {
    if (sub) return;
    const down = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest?.(".menu")) onclose();
    };
    const blur = () => onclose();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", blur);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("resize", blur);
    };
  });

  function showSub(i: number, target: HTMLElement) {
    const r = target.getBoundingClientRect();
    openSub = { i, x: r.right + 2, y: r.top - 5, flipX: r.left - 2 };
  }

  function activate(it: MenuItem, i: number, e: MouseEvent) {
    if (it.items) return showSub(i, e.currentTarget as HTMLElement);
    if (it.pick) {
      picking = it;
      return;
    }
    ondone();
    it.run?.();
  }

  function confirmPick() {
    const ms = new Date(pickValue).getTime();
    if (!picking || !Number.isFinite(ms)) return;
    const run = picking.pick!;
    ondone();
    run(ms);
  }

  function onkey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.stopPropagation();
      onclose();
      return;
    }
    const buttons = [...(el?.querySelectorAll<HTMLElement>(":scope > [role^=menuitem]:not(:disabled)") ?? [])];
    const i = buttons.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = (i + (e.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length;
      buttons[next]?.focus();
    } else if (e.key === "ArrowRight" && i >= 0 && buttons[i].dataset.sub) {
      e.preventDefault();
      showSub(Number(buttons[i].dataset.index), buttons[i]);
    } else if (e.key === "ArrowLeft" && sub) {
      e.preventDefault();
      onclose();
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="menu" class:sub bind:this={el} role="menu" tabindex="-1" style:left="{left}px" style:top="{top}px" onkeydown={onkey}>
  {#if picking}
    <form
      class="pick"
      onsubmit={(e) => {
        e.preventDefault();
        confirmPick();
      }}
    >
      <span class="pick-title">{picking.label?.replace("…", "")}</span>
      <input type="datetime-local" bind:value={pickValue} min={localValue(Date.now())} />
      <div class="pick-actions">
        <button type="button" class="btn btn-quiet" onclick={() => (picking = null)}>Indietro</button>
        <button type="submit" class="btn btn-primary">OK</button>
      </div>
    </form>
  {:else}
    {#each items as it, i (i)}
      {#if it.sep}
        <div class="sep" role="separator"></div>
      {:else if it.heading}
        <div class="heading">{it.heading}</div>
      {:else}
        <button
          role={it.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
          aria-checked={it.checked}
          aria-haspopup={it.items ? "menu" : undefined}
          aria-expanded={it.items ? openSub?.i === i : undefined}
          data-sub={it.items ? "1" : undefined}
          data-index={i}
          class:danger={it.danger}
          class:open={openSub?.i === i}
          disabled={it.disabled}
          onmouseenter={(e) => (it.items ? showSub(i, e.currentTarget) : (openSub = null))}
          onclick={(e) => activate(it, i, e)}
        >
          <span class="ico">
            {#if it.color}<span class="swatch" style:background={it.color}></span>{:else if it.icon}<Icon name={it.icon} size={16} />{/if}
          </span>
          <span class="lbl">{it.label}</span>
          {#if it.checked}<span class="tick"><Icon name="check" size={14} /></span>{/if}
          {#if it.hint}<kbd>{it.hint}</kbd>{/if}
          {#if it.items}<span class="more"><Icon name="chevron" size={12} /></span>{/if}
        </button>
      {/if}
    {/each}
  {/if}
</div>

{#if openSub && items[openSub.i]?.items}
  <Self items={items[openSub.i].items!} x={openSub.x} y={openSub.y} flipX={openSub.flipX} sub onclose={() => (openSub = null)} {ondone} />
{/if}

<style>
  .menu {
    position: fixed;
    z-index: 200;
    min-width: 220px;
    max-width: 320px;
    max-height: calc(100vh - 16px);
    overflow-y: auto;
    padding: 5px;
    border-radius: var(--r-md);
    background: var(--paper);
    box-shadow: var(--shadow-sheet);
    animation: settle 0.14s var(--ease-out);
    outline: none;
  }
  button {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    height: 32px;
    padding: 0 10px 0 8px;
    border-radius: var(--r-sm);
    font-size: var(--t-sm);
    color: var(--ink);
    text-align: left;
    outline: none;
  }
  button:hover:not(:disabled),
  button:focus-visible,
  button.open {
    background: var(--paper-2);
  }
  button:disabled {
    color: var(--ink-3);
    opacity: 0.6;
  }
  button.danger {
    color: var(--f-trash);
  }
  .ico {
    display: grid;
    place-items: center;
    width: 18px;
    flex: none;
    color: var(--ink-2);
  }
  .swatch {
    width: 12px;
    height: 12px;
    border-radius: 3px;
  }
  .lbl {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tick {
    display: inline-flex;
    color: var(--cobalt);
  }
  .more {
    display: inline-flex;
    color: var(--ink-3);
  }
  kbd {
    font-size: 0.68rem;
  }
  .sep {
    height: 1px;
    margin: 5px 6px;
    background: var(--rule-soft);
  }
  .heading {
    padding: 8px 10px 4px;
    font-size: 0.68rem;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--ink-3);
  }
  .pick {
    display: grid;
    gap: 10px;
    padding: 8px;
  }
  .pick-title {
    font-size: var(--t-sm);
    font-weight: 600;
  }
  .pick input {
    height: 34px;
    padding: 0 8px;
    border-radius: var(--r-sm);
    border: 0;
    box-shadow: inset 0 0 0 1px var(--rule);
    font: inherit;
    font-size: var(--t-sm);
  }
  .pick-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
  .pick-actions .btn {
    width: auto;
    height: 30px;
  }
</style>
