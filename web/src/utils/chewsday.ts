import { computed } from "vue";
import { useCurrentUser } from "../composables/useCurrentUser";

// Chewsday is only for Gumsbolt and Spoon.
const CHEWSDAY_USERS = ["gumsbolt", "spoon"];

export function useCanChewsday() {
  const { currentUser } = useCurrentUser();
  return computed(() => {
    const u = currentUser.value;
    if (!u) return false;
    return [u.displayName, u.firstName].some(n => n && CHEWSDAY_USERS.includes(n.trim().toLowerCase()));
  });
}
