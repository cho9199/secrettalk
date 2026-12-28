<script setup lang="ts">
import { IonInput } from '@ionic/vue';
import { displayName } from '@/stores/displayName';
</script>

<template>
  <div class="name-field">
    <ion-input
      v-model="displayName"
      class="vc-field"
      label="내 이름"
      label-placement="stacked"
      placeholder="대화에 사용할 이름"
      :maxlength="24"
    />
  </div>
</template>

<style scoped>
.name-field {
  margin: 0 0 1rem;
}
</style>
