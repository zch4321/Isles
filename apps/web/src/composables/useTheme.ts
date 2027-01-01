import { onBeforeUnmount, ref, watchEffect } from 'vue';
import { readStorage, writeStorage } from '@/lib/utils';
export function useTheme() {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const initial = readStorage('isles.theme');
  const dark = ref(initial === 'dark' || (initial !== 'light' && media.matches));
  let system = initial !== 'dark' && initial !== 'light';
  function toggle() {
    system = false;
    dark.value = !dark.value;
    writeStorage('isles.theme', dark.value ? 'dark' : 'light');
  }
  function follow() {
    if (system) dark.value = media.matches;
  }
  media.addEventListener('change', follow);
  onBeforeUnmount(() => media.removeEventListener('change', follow));
  watchEffect(() => {
    document.documentElement.dataset.theme = dark.value ? 'dark' : 'light';
    const color = getComputedStyle(document.documentElement).getPropertyValue('--sidebar').trim();
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
      meta.content = color;
  });
  return { dark, toggle };
}
