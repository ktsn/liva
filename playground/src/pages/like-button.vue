<script setup lang="ts">
import { ref } from 'vue'

const liked = ref(false)
</script>

<template>
  <section class="demo">
    <h1>Like button</h1>
    <p>A lasting favorite with a brief celebration each time you like it.</p>
    <button
      v-liva:like="{ liked }"
      :aria-pressed="liked"
      aria-label="Like"
      class="like-button"
      @click="liked = !liked"
    >
      <span v-liva-target:heart aria-hidden="true" class="heart" data-testid="heart">♥</span>
      <span v-liva-target:sparkLeft aria-hidden="true" class="spark spark-left" data-testid="spark"
      >✦</span>
      <span v-liva-target:sparkTop aria-hidden="true" class="spark spark-top" data-testid="spark"
      >✦</span>
      <span
        v-liva-target:sparkRight
        aria-hidden="true"
        class="spark spark-right"
        data-testid="spark"
      >✦</span>
    </button>
  </section>
</template>

<style scoped>
.like-button {
  position: relative;
  display: grid;
  place-items: center;
  inline-size: 112px;
  block-size: 112px;
  border: 1px solid #d8ded2;
  border-radius: 50%;
  background: #fffefa;
}

.heart {
  display: block;
  font-size: 64px;
  line-height: 1;
}

.spark {
  position: absolute;
  color: #d54b70;
  font-size: 24px;
  pointer-events: none;

  &.spark-left {
    inset-inline-start: 6px;
    inset-block-start: 28px;
  }

  &.spark-top {
    inset-inline-start: 44px;
    inset-block-start: 0;
  }

  &.spark-right {
    inset-inline-end: 6px;
    inset-block-start: 28px;
  }
}
</style>

<liva lang="liva">
motion like(liked: boolean) {
  layer favorite {
    @tween(duration: 180, easing: easeOut)
    heart {
      color: #7b8981
      scale: 1
    }

    sparkLeft { opacity: 0; translate: 0 0; scale: 0.4 }
    sparkTop { opacity: 0; translate: 0 0; scale: 0.4 }
    sparkRight { opacity: 0; translate: 0 0; scale: 0.4 }

    state unliked initial {}

    state liked {
      heart { color: #d54b70 }
    }

    transition unliked -> liked when liked {
      @tween(duration: 550, easing: easeOut)
      heart {
        scale ~> {
          35%: 1.3
          65%: 0.92
        }
      }

      sparkLeft {
        opacity ~> { 15%: 1; 75%: 0 }
        translate ~> { 85%: -22px -22px }
        scale ~> { 50%: 1.2 }
      }

      sparkTop {
        opacity ~> { 15%: 1; 75%: 0 }
        translate ~> { 85%: 0 -28px }
        scale ~> { 50%: 1.2 }
      }

      sparkRight {
        opacity ~> { 15%: 1; 75%: 0 }
        translate ~> { 85%: 22px -22px }
        scale ~> { 50%: 1.2 }
      }
    }

    transition liked -> unliked when !liked {}
  }
}
</liva>
