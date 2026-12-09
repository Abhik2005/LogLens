<!-- Vue demo for LogLens: only the <script> block is scanned. -->
<template>
  <div>{{ message }}</div>
  <!-- console.log('this template decoy is not scanned') -->
</template>

<script lang="ts">
import { ref } from 'vue';

const message = ref('hello');

console.log('vue setup log');
console?.debug('optional chaining is detected by the AST parser');

function onClick(): void {
}

void onClick();
</script>
