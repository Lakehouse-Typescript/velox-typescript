import type { Metadata, Schema } from 'arrow-typescript';

// Exact schemas are available for Arrow scans and fully typed projections.
// Each binding belongs to one plan, since later operators can change its schema.
export const arrowSources = new WeakMap<object, { schema: Schema; fileMetadata?: Metadata }>();
