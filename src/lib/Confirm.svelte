<script lang="ts">
  import { mail } from "./state.svelte";

  let { confirm: c }: { confirm: NonNullable<typeof mail.confirm> } = $props();
  let checked = $state(false);
  let ok: HTMLButtonElement | undefined = $state();

  $effect(() => ok?.focus());

  function done(yes: boolean) {
    // La prop segue mail.confirm: va letta prima di chiudere
    const run = c.run;
    mail.confirm = null;
    if (yes) run(checked);
  }
</script>

<div class="scrim" role="presentation" onclick={(e) => e.target === e.currentTarget && done(false)}>
  <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-text">
    <h2 id="confirm-title">{c.title}</h2>
    <p id="confirm-text">{c.text}</p>
    {#if c.check}
      <label class="check"><input type="checkbox" bind:checked /> {c.check}</label>
    {/if}
    <div class="actions">
      <button class="btn btn-quiet" onclick={() => done(false)}>Annulla</button>
      <button class="btn btn-primary" bind:this={ok} onclick={() => done(true)}>{c.ok}</button>
    </div>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 150;
    display: grid;
    place-items: center;
    background: oklch(0.22 0 0 / 0.28);
    animation: fade 0.15s ease-out;
  }
  .dialog {
    width: min(420px, calc(100vw - 48px));
    padding: 20px 20px 16px;
    border-radius: var(--r-lg);
    background: var(--paper);
    box-shadow: var(--shadow-sheet);
    animation: settle 0.18s var(--ease-out);
  }
  h2 {
    margin: 0 0 8px;
    font-size: var(--t-lg);
    font-weight: 650;
  }
  p {
    margin: 0;
    font-size: var(--t-md);
    color: var(--ink-2);
    line-height: 1.5;
  }
  .check {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 14px;
    font-size: var(--t-md);
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 20px;
  }
  @keyframes fade {
    from {
      opacity: 0;
    }
  }
</style>
