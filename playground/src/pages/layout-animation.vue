<script setup lang="ts">
import { ref } from 'vue'
import TopicCard from '../components/TopicCard.vue'

const topics = ref([
  {
    id: 'garden',
    category: 'Make room',
    title: 'A garden in a small space',
    summary: 'Start with a sunny corner and something you like to cook.',
    details: [
      'A few pots can make a balcony feel like a garden. Choose herbs you use often, leave room for watering, and notice how the light moves through the day.',
      'The card takes its natural height from this text. Open another topic, move this one, or change your mind before the movement finishes.',
    ],
  },
  {
    id: 'walk',
    category: 'Take a break',
    title: 'The long way home',
    summary: 'A familiar route can still have a different turn.',
    details: [
      'Leave a little space in the afternoon for a walk without a destination. A quiet side street, a new bookshop, or the shade of a tree can be enough of a plan.',
      'Try moving an open card up or down. Its content stays with the same card while the surrounding topics find their new places.',
    ],
  },
  {
    id: 'table',
    category: 'Get together',
    title: 'A table for good conversation',
    summary: 'Keep the food simple and leave the evening open.',
    details: [
      'A shared meal does not need a special occasion. Make something that can wait, put water on the table, and let everyone bring a story from their day.',
      'The header keeps its shape while the card changes size. Corners and shadows follow the current styling, and the text uses its destination layout.',
    ],
  },
])
const announcement = ref('')

function move(id: string, direction: -1 | 1) {
  const next = [...topics.value]
  const index = next.findIndex((topic) => topic.id === id)
  // Move events come only from the currently rendered keyed cards.
  const topic = next[index]!
  const destination = (index + direction + next.length) % next.length

  next.splice(index, 1)
  next.splice(destination, 0, topic)
  topics.value = next
  announcement.value = `${topic.title} moved to position ${destination + 1} of ${next.length}.`
}

function reverse() {
  topics.value = topics.value.toReversed()
  announcement.value = 'Topic order reversed.'
}
</script>

<template>
  <section aria-labelledby="layout-animation-title" class="layout-demo">
    <h1 id="layout-animation-title">Layout transitions</h1>
    <div class="layout-actions">
      <button class="layout-reverse" @click="reverse">Reverse order</button>
      <p class="layout-hint">↑ and ↓ move a topic, wrapping at either end.</p>
    </div>
    <p class="layout-status" role="status">{{ announcement }}</p>
    <!-- Keep the list in its own Vue block so Liva captures positions before the keyed patch. -->
    <ol v-if="topics.length" v-liva:topicOrder aria-label="Topics" class="topic-list">
      <li v-for="topic in topics" :key="topic.id" v-liva-target:[topic.id] :data-topic="topic.id">
        <TopicCard :topic="topic" @move="move(topic.id, $event)" />
      </li>
    </ol>
  </section>
</template>

<style scoped>
.layout-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
}

.layout-reverse {
  padding-block: 10px;
  padding-inline: 16px;
  border: 1px solid #c7d6bd;
  border-radius: 10px;
  background: #dce6d5;
  color: inherit;
}

.layout-hint,
.layout-status {
  margin: 0;
  color: #64766f;
  font-size: 13px;
  line-height: 1.5;
}

.layout-status {
  min-block-size: 3em;
  padding-block: 8px;
}

.topic-list {
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 0;
  margin: 0;
  list-style: none;
}
</style>

<liva lang="liva">
motion topicOrder {
  layer base {
    @spring(duration: 500, bounce: .1)
    garden, walk, table { $layout: position }
  }
}
</liva>
