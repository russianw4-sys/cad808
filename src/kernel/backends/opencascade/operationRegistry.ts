import type { OpenCascadeInstance, TopoDS_Shape } from 'opencascade.js';
import type { ResolvedCadFeature } from '../../../data/schema';
import type { OcctScope } from './occtScope';

export interface OcctBuildContext {
  readonly oc: OpenCascadeInstance;
  readonly scope: OcctScope;
  readonly shapes: ReadonlyMap<string, TopoDS_Shape>;
}

/**
 * Jednotné rozhraní pro každou CAD operaci v registru OpenCascade.js kernelu.
 */
export interface IOcctOperation<TFeature extends ResolvedCadFeature = ResolvedCadFeature> {
  readonly kind: TFeature['kind'];
  execute(feature: TFeature, context: OcctBuildContext): TopoDS_Shape;
}

export class OcctOperationRegistry {
  private readonly handlers = new Map<string, IOcctOperation<ResolvedCadFeature>>();

  register<TFeature extends ResolvedCadFeature>(operation: IOcctOperation<TFeature>): this {
    this.handlers.set(operation.kind, operation as unknown as IOcctOperation<ResolvedCadFeature>);
    return this;
  }

  execute(feature: ResolvedCadFeature, context: OcctBuildContext): TopoDS_Shape {
    const handler = this.handlers.get(feature.kind);
    if (!handler) {
      throw new Error(`Operace "${feature.kind}" není v registru OCCT kernelu registrována.`);
    }
    return handler.execute(feature, context);
  }
}
