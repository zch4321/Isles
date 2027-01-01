import { computed, ref, onBeforeUnmount, onMounted, watch } from 'vue';
import type { OrgLayout } from '@/lib/org-layout';

// The map owns its camera. Streaming updates must not discard a user's pan or zoom.
export function useOrgCamera(props: { layout: OrgLayout }, clear: () => void) {
  const viewportRef = ref<HTMLElement>();
  const panX = ref(24);
  const panY = ref(24);
  const scale = ref(0.88);
  const dragging = ref(false);

  const autoFit = ref(true);
  const detail = computed(() => scale.value >= 0.72 && (props.layout.nodes[0]?.height ?? 76) >= 70);
  const viewportWidth = ref(0);
  let dragStartX = 0;
  let dragStartY = 0;
  let startPanX = 0;
  let startPanY = 0;

  let pendingFit = 0;
  let observer: ResizeObserver;
  let previousWidth = 0,
    previousHeight = 0;
  function resize() {
    const el = viewportRef.value;
    if (!el?.clientWidth || !el.clientHeight) return;
    viewportWidth.value = el.clientWidth;
    cancelAnimationFrame(pendingFit);
    pendingFit = requestAnimationFrame(() => {
      if (!el.clientWidth || !el.clientHeight) return;
      if (autoFit.value) fitToView();
      else if (previousWidth) {
        panX.value += Math.round((el.clientWidth - previousWidth) / 2);
        panY.value += Math.round((el.clientHeight - previousHeight) / 2);
      }
      previousWidth = el.clientWidth;
      previousHeight = el.clientHeight;
    });
  }
  onMounted(() => {
    observer = new ResizeObserver(resize);
    observer.observe(viewportRef.value!);
    resize();
  });
  onBeforeUnmount(() => {
    observer.disconnect();
    cancelAnimationFrame(pendingFit);
  });

  function fitToView() {
    const el = viewportRef.value;
    if (!el) return;
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    if (!vw || !vh) return;
    const { width, height } = props.layout.bounds;
    autoFit.value = true;
    const fit = Math.min(1.14, Math.max(0.08, Math.min((vw - 18) / width, (vh - 42) / height)));
    scale.value = fit;
    panX.value = Math.round((vw - width * fit) / 2);
    panY.value = Math.round((vh - 42 - height * fit) / 2 + 4);
  }

  function centerOn(id: string) {
    const el = viewportRef.value;
    const anchor = props.layout.anchorOf.get(id);
    if (!el || !anchor) return;
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    autoFit.value = false;
    const targetScale = Math.max(scale.value, 0.94);
    scale.value = targetScale;
    panX.value = Math.round(vw / 2 - (anchor.x + anchor.width / 2) * targetScale);
    panY.value = Math.round(vh / 2 - (anchor.y + anchor.height / 2) * targetScale);
  }

  watch(
    () =>
      [
        props.layout.bounds.width,
        props.layout.bounds.height,
        !!props.layout.islands.length,
        props.layout.vertical,
      ] as const,
    (v, prev) => {
      if (v.every((n, i) => n === prev[i])) return;
      if (v[2] !== prev[2] || v[3] !== prev[3]) autoFit.value = true;
      if (autoFit.value) resize();
    },
    { flush: 'post' },
  );

  function reveal(id: string) {
    const el = viewportRef.value;
    const a = props.layout.anchorOf.get(id);
    if (!el?.clientWidth || !a) return;
    const x = a.x * scale.value + panX.value,
      y = a.y * scale.value + panY.value;
    if (
      x < 4 ||
      x + a.width * scale.value > el.clientWidth - 4 ||
      y < 4 ||
      y + a.height * scale.value > el.clientHeight - 40 ||
      scale.value < 0.57
    )
      centerOn(id);
  }
  function zoomBy(delta: number, clientX?: number, clientY?: number) {
    const el = viewportRef.value;
    const next = Math.min(1.9, Math.max(0.08, Number((scale.value + delta).toFixed(2))));
    if (!el || next === scale.value) return;
    autoFit.value = false;
    const rect = el.getBoundingClientRect();
    const cx = clientX !== undefined ? clientX - rect.left : rect.width / 2;
    const cy = clientY !== undefined ? clientY - rect.top : rect.height / 2;
    const worldX = (cx - panX.value) / scale.value;
    const worldY = (cy - panY.value) / scale.value;
    scale.value = next;
    panX.value = Math.round(cx - worldX * next);
    panY.value = Math.round(cy - worldY * next);
  }

  function onWheel(event: WheelEvent) {
    if ((event.target as Element).closest('.map-zoom') || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    zoomBy(event.deltaY < 0 ? 0.08 : -0.08, event.clientX, event.clientY);
  }
  const pointers = new Map<number, { x: number; y: number }>();
  let lastDistance = 0;
  let didMove = false;
  function onPointerDown(event: PointerEvent) {
    if (
      event.button !== 0 ||
      (event.target as Element).closest('button,a,input,[data-org-interactive]')
    )
      return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    dragging.value = true;
    didMove = false;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    startPanX = panX.value;
    startPanY = panY.value;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }
  function onPointerMove(event: PointerEvent) {
    if (!dragging.value || !pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const [a, b] = Array.from(pointers.values());
    if (a && b) {
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      if (lastDistance > 0)
        zoomBy(scale.value * (dist / lastDistance - 1), (a.x + b.x) / 2, (a.y + b.y) / 2);
      lastDistance = dist;
      didMove = true;
      return;
    }
    const dx = event.clientX - dragStartX,
      dy = event.clientY - dragStartY;
    if (Math.abs(dx) + Math.abs(dy) < 3 && !didMove) return;
    didMove = true;
    autoFit.value = false;
    panX.value = startPanX + dx;
    panY.value = startPanY + dy;
  }
  function onPointerUp(event: PointerEvent) {
    if (!pointers.delete(event.pointerId)) return;
    if (!didMove && event.type === 'pointerup') clear();
    dragging.value = pointers.size > 0;
    const first = Array.from(pointers.values())[0];
    if (first) {
      dragStartX = first.x;
      dragStartY = first.y;
      startPanX = panX.value;
      startPanY = panY.value;
    }
    lastDistance = 0;
  }

  return {
    viewportRef,
    viewportWidth,
    scale,
    detail,
    dragging,
    fitToView,
    zoomBy,
    centerOn,
    reveal,
    transform: computed(
      () => `translate3d(${panX.value}px, ${panY.value}px,0) scale(${scale.value})`,
    ),
    onWheel,
    onPointerDown,
    onPointerMove,
    onPointerUp,
  };
}
