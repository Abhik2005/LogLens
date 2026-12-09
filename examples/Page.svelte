<!-- Svelte demo for LogLens: only the <script> block is scanned. -->
<script module>
  console.info('svelte module log');
</script>

<script>
  let count = $state(0);
  console.log('svelte component log');

  function increment() {
    count += 1;
  }
</script>

<button onclick={increment}>count: {count}</button>
<!-- console.log('this markup decoy is not scanned') -->
