import type { AssemblyDocument } from './schema';
import type { KinematicChain, JointState } from './kinematics';
import { solveKinematicChain, clampJointState } from './kinematics';
import type { AttachedHardwareEntry } from './bomSerializer';
import { generateAssemblyBom } from './bomSerializer';
import {
  buildAssemblyDag,
  detectDagCycles,
  findAffectedComponents,
  auditAssemblyConstraints,
  type AssemblyDag,
} from './dependencyAudit';
import { DynamicBvhSpatialIndex } from './bvhSpatialIndex';
import { AssemblyAsyncJobQueue } from './sceneGraphManager';
import {
  propagateParametersToAssembly,
  type ParameterTable,
} from './parametricSync';

/**
 * Transakční stavový manažer (Assembly Transactional State Manager) s dirty-bit propagací
 * a asynchronní frontou úloh.
 * Zajišťuje atomické operace, audit závislostí, ochranu proti cyklům, okamžitý rollback
 * a vysokou snímkovou frekvenci (60 FPS) při manipulaci.
 */

export interface AssemblyStateSnapshot {
  readonly assembly: AssemblyDocument;
  readonly chain: KinematicChain;
  readonly parameters: ParameterTable;
  readonly attachedHardware: readonly AttachedHardwareEntry[];
}

export interface TransactionResult {
  readonly success: boolean;
  readonly transactionLabel: string;
  readonly dirtyComponentIds: readonly string[];
  readonly rolledBack: boolean;
  readonly error?: string;
  readonly diagnostics: readonly string[];
}

export class AssemblyTransactionalStateManager {
  private currentSnapshot: AssemblyStateSnapshot;
  private readonly undoStack: AssemblyStateSnapshot[] = [];
  private readonly redoStack: AssemblyStateSnapshot[] = [];
  private readonly maxHistory: number;
  private dag: AssemblyDag;
  private readonly bvhIndex = new DynamicBvhSpatialIndex();
  private readonly asyncJobQueue = new AssemblyAsyncJobQueue();
  private readonly dirtyComponents = new Set<string>();

  constructor(initialState: AssemblyStateSnapshot, maxHistory = 50) {
    this.currentSnapshot = initialState;
    this.maxHistory = maxHistory;
    this.dag = buildAssemblyDag(initialState.assembly);
    this.updateBvhIndex();
  }

  getSnapshot(): AssemblyStateSnapshot {
    return this.currentSnapshot;
  }

  getBvhIndex(): DynamicBvhSpatialIndex {
    return this.bvhIndex;
  }

  getAsyncJobQueue(): AssemblyAsyncJobQueue {
    return this.asyncJobQueue;
  }

  getDirtyComponents(): ReadonlySet<string> {
    return this.dirtyComponents;
  }

  clearDirtyBits(): void {
    this.dirtyComponents.clear();
  }

  /**
   * Spustí atomickou transakci s validací DAG závislostí a limitů.
   * Při jakékoli chybě provede rollback a zachová předchozí stav.
   */
  commitTransaction(
    label: string,
    transformFn: (current: AssemblyStateSnapshot) => AssemblyStateSnapshot,
  ): TransactionResult {
    const prev = this.currentSnapshot;
    const diagnostics: string[] = [];

    try {
      const candidate = transformFn(prev);

      // 1. Audit závislostí a detekce cyklických vazeb v DAG
      const newDag = buildAssemblyDag(candidate.assembly);
      const cycle = detectDagCycles(newDag);
      if (cycle) {
        diagnostics.push(`Cyklická závislost detekována: ${cycle.join(' → ')}`);
        return {
          success: false,
          transactionLabel: label,
          dirtyComponentIds: [],
          rolledBack: true,
          error: `Cyklická závislost v sestavě (${cycle.join(' → ')}). Transakce vrácena.`,
          diagnostics,
        };
      }

      // 2. Audit geometrických vazeb (minimální délky, limity)
      const audit = auditAssemblyConstraints(candidate.assembly, candidate.parameters);
      if (!audit.valid) {
        const blocker = audit.issues.find((i) => i.severity === 'error');
        diagnostics.push(blocker?.message_cs ?? 'Porušení geometrických vazeb.');
        return {
          success: false,
          transactionLabel: label,
          dirtyComponentIds: [],
          rolledBack: true,
          error: blocker?.message_cs ?? 'Porušení geometrických vazeb.',
          diagnostics,
        };
      }

      // 3. Detekce ovlivněných komponent (dirty bits)
      const affected = new Set<string>();
      for (const comp of candidate.assembly.components) {
        const prevComp = prev.assembly.components.find((c) => c.id === comp.id);
        if (
          !prevComp ||
          prevComp.lengthMm !== comp.lengthMm ||
          prevComp.transform.position[0] !== comp.transform.position[0] ||
          prevComp.transform.position[1] !== comp.transform.position[1] ||
          prevComp.transform.position[2] !== comp.transform.position[2] ||
          prevComp.transform.rotationDeg[2] !== comp.transform.rotationDeg[2]
        ) {
          affected.add(comp.id);
          this.dirtyComponents.add(comp.id);
        }
      }

      // 4. Potvrzení transakce a uložení do historie Undo
      this.undoStack.push(prev);
      if (this.undoStack.length > this.maxHistory) {
        this.undoStack.shift();
      }
      this.redoStack.length = 0; // Nová transakce maže Redo větev

      this.currentSnapshot = candidate;
      this.dag = newDag;
      this.updateBvhIndex();

      diagnostics.push(`Transakce "${label}" úspěšně potvrzena. Ovlivněno komponent: ${affected.size}.`);
      return {
        success: true,
        transactionLabel: label,
        dirtyComponentIds: Array.from(affected),
        rolledBack: false,
        diagnostics,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.push(`Výjimka při provádění transakce: ${msg}`);
      return {
        success: false,
        transactionLabel: label,
        dirtyComponentIds: [],
        rolledBack: true,
        error: msg,
        diagnostics,
      };
    }
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;

    this.redoStack.push(this.currentSnapshot);
    this.currentSnapshot = prev;
    this.dag = buildAssemblyDag(prev.assembly);
    this.updateBvhIndex();
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;

    this.undoStack.push(this.currentSnapshot);
    this.currentSnapshot = next;
    this.dag = buildAssemblyDag(next.assembly);
    this.updateBvhIndex();
    return true;
  }

  private updateBvhIndex(): void {
    for (const comp of this.currentSnapshot.assembly.components) {
      const p = comp.transform.position;
      const w = comp.sectionWidthMm;
      const h = comp.sectionHeightMm;
      const len = comp.lengthMm;

      this.bvhIndex.updateItem(comp.id, {
        min: [p[0] - w * 0.5, p[1] - h * 0.5, p[2] - len * 0.5],
        max: [p[0] + w * 0.5, p[1] + h * 0.5, p[2] + len * 0.5],
      });
    }
    this.bvhIndex.rebuildIfDirty();
  }
}
