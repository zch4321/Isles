import type { HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';
export const inputStyle = (classes?: HTMLAttributes['class']) =>
  cn(
    'h-9 w-full min-w-0 rounded-lg border border-input bg-surface px-3 py-1 text-base shadow-1 transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive md:text-sm',
    classes,
  );
