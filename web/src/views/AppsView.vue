<template>
  <div class="page apps-page">
    <div class="landing-header">
      <PageHeader back-to="/" title="Apps" />
      <UserBadge class="landing-user-info" />
    </div>

    <!-- Snexercise, Chewsday and Counters are separate projects on the same site, so their icons are bound (:src) to keep Vite from looking for them in this build. -->
    <ul class="apps-list">
      <li class="apps-item">
        <img class="apps-icon" src="/photos-app/icon-192.png" alt="" />
        <div class="apps-text">
          <h2>Photo Archives</h2>
          <p>Browse the albums, search the photos, see them on a map, and upload your own.</p>
        </div>
        <div class="apps-actions">
          <router-link to="/archives/app" class="btn-primary">Get the app</router-link>
        </div>
      </li>

      <li class="apps-item">
        <img class="apps-icon" src="/reviews-app/icon-192.png" alt="" />
        <div class="apps-text">
          <h2>Brunch Reviews</h2>
          <p>Read and write reviews of everything we read, watch, play, eat and drink.</p>
        </div>
        <div class="apps-actions">
          <router-link to="/reviews/app" class="btn-primary">Get the app</router-link>
        </div>
      </li>

      <li class="apps-item">
        <img class="apps-icon" :src="'/snexercise/icons/icon-192.png'" alt="" />
        <div class="apps-text">
          <h2>Snexercise</h2>
          <p>Log your exercise, and track runs, walks and rides on a map. Android.</p>
        </div>
        <div class="apps-actions">
          <a :href="'/snexercise/snexercise.apk'" download="snexercise.apk" class="btn-primary">Download</a>
        </div>
      </li>

      <li class="apps-item">
        <img class="apps-icon" :src="'/chewsday/app/icon-192.png'" alt="" />
        <div class="apps-text">
          <h2>Chewsday</h2>
          <p v-if="canChewsday">To install it, open Chewsday and choose <strong>Get the app</strong> from the ⋮ menu.</p>
          <p v-else>The shopping list. Gumsbolt &amp; Spoon only for now.</p>
        </div>
        <div class="apps-actions">
          <a v-if="canChewsday" href="/chewsday" class="btn-primary">Get the app</a>
          <button v-else type="button" class="btn-primary" disabled>Get the app</button>
        </div>
      </li>

      <li class="apps-item">
        <div class="apps-icon apps-icon--todo" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="30" height="30"><path d="M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3z" fill="#fff"/><path d="M10 16.4l-4.2-4.2 1.4-1.4 2.8 2.8 6.8-6.8 1.4 1.4z" fill="#3f51b5"/></svg>
        </div>
        <div class="apps-text">
          <h2>Todo</h2>
          <p>A to-do list widget for your Home Screen. Tick things off and they're gone by morning. Android.</p>
        </div>
        <div class="apps-actions">
          <a :href="'/todo/todo.apk'" download="todo.apk" class="btn-primary">Download</a>
        </div>
      </li>

      <li class="apps-item">
        <div class="apps-icon apps-icon--allowance" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="30" height="30"><path d="M6 3h12v2h-1.5c0 4.5-2.6 6-4.3 7 1.7 1 4.3 2.5 4.3 7H18v2H6v-2h1.5c0-4.5 2.6-6 4.3-7-1.7-1-4.3-2.5-4.3-7H6z" fill="#fff"/></svg>
        </div>
        <div class="apps-text">
          <h2>Allowance</h2>
          <p>One shared time limit for the apps you pick, like 10 minutes a day across Facebook, Instagram and YouTube. Android.</p>
        </div>
        <div class="apps-actions">
          <a :href="'/allowance/allowance.apk'" download="allowance.apk" class="btn-primary">Download</a>
        </div>
      </li>

      <li class="apps-item">
        <div class="apps-icon apps-icon--counters" aria-hidden="true">
          <svg viewBox="0 0 32 32" width="30" height="30"><path d="M8 26 16 5l8 21-8-6z" fill="currentColor"/></svg>
        </div>
        <div class="apps-text">
          <h2>Spoon's Counters</h2>
          <p>Counter-item suggestions for Deadlock, live from your match. Windows.</p>
        </div>
        <div class="apps-actions">
          <a href="/counters" class="btn-primary">Download</a>
        </div>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import PageHeader from "../components/PageHeader.vue";
import UserBadge from "../components/UserBadge.vue";
import { useCanChewsday } from "../utils/chewsday";
const canChewsday = useCanChewsday();
</script>

<style scoped>
.apps-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 12px; }
.apps-item { display: flex; align-items: center; gap: 16px; background: #313244; border-radius: 16px; padding: 16px 18px; }
.apps-icon { flex: none; width: 56px; height: 56px; border-radius: 22%; object-fit: cover; }
.apps-icon--todo { display: flex; align-items: center; justify-content: center; background: #3f51b5; }
.apps-icon--allowance { display: flex; align-items: center; justify-content: center; background: #00897b; }
.apps-icon--counters { display: flex; align-items: center; justify-content: center; background: #1e1e2e; color: #f38ba8; }
.apps-text { flex: 1; min-width: 0; }
.apps-text h2 { color: #cba6f7; font-size: 1.15rem; margin-bottom: 4px; }
.apps-text p { color: #a6adc8; font-size: 0.9rem; line-height: 1.45; margin: 0; }
.apps-text strong { color: #cdd6f4; }
.apps-actions { flex: none; display: flex; flex-direction: column; gap: 8px; }
.apps-actions a, .apps-actions button { text-decoration: none; text-align: center; white-space: nowrap; }
.apps-actions button:disabled { opacity: 0.4; }
@media (max-width: 560px) {
  .apps-item { flex-wrap: wrap; }
  .apps-text { flex-basis: calc(100% - 72px); }
  .apps-actions { flex-direction: row; width: 100%; }
  .apps-actions a, .apps-actions button { flex: 1; }
}
</style>
