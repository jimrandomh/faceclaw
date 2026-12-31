import { type InputEvent } from "../../ui/gestures";
import { IconGrid, type IconGridCell, type IconGridOptions } from "../../ui/icon-grid";
import { type LayerContext } from "../../ui/layers";

/** Label brightness of a carried cell, and of the place it left while it hovers over a folder. */
const LIFTED_LABEL_VALUE = 255;
const VACATED_LABEL_VALUE = 60;

/** A cell that keeps its identity while the grid is rearranged. */
type ArrangeableCell = { key: string; label: string };

export type LauncherGridOptions<T> = IconGridOptions<T> & {
  /** Whether `cell` can be put into `target`: an app into a folder. */
  canPutInto?: (cell: T, target: T) => boolean;
  /** A cell was put down: into `target`, or where `keys` has it among this grid's cells. */
  onPutDown: (cell: T, target: T | null, keys: string[]) => void;
};

/** A cell picked up to be moved. */
type Carry = {
  key: string;
  /** The grid's cells as they would be left now. */
  keys: string[];
  /**
   * Hovering over a folder: put down here, the app goes into it. `step` is
   * how it got there; the same again goes past, taking the folder's place.
   */
  into: { key: string; step: number } | null;
};

/**
 * An icon grid whose cells can be rearranged. While one is carried, the
 * steps that move the selection move it instead, the others making room as
 * it goes: one place at a time on the ring, the arms and the watch crown,
 * four ways on the watch. A click puts it down, a double-click cancels.
 */
export class LauncherGrid<T extends ArrangeableCell> extends IconGrid<T> {
  private carry: Carry | null = null;

  constructor(private readonly host: LauncherGridOptions<T>) {
    super({
      ...host,
      items: () => this.cells(),
      describe: (cell, selected) => this.describeCell(cell, selected),
    });
  }

  /** What is being moved, and the folder it would go into; null while nothing is. */
  get carried(): { cell: T; into: T | null } | null {
    if (!this.carry) return null;
    const cell = this.find(this.carry.key);
    return cell ? { cell, into: this.find(this.carry.into?.key) } : null;
  }

  selectKey(key: string): void {
    const index = this.cells().findIndex((cell) => cell.key === key);
    if (index >= 0) this.selectIndex(index);
  }

  pickUp(key: string): void {
    const keys = this.cells().map((cell) => cell.key);
    if (!keys.includes(key)) return;
    this.carry = { key, keys, into: null };
    this.stepTo(keys.indexOf(key));
  }

  putDown(): void {
    const { carry, carried } = this;
    this.carry = null;
    if (!carry || !carried) return;
    const isMoved = this.cells().some((cell, index) => cell.key !== carry.keys[index]);
    if (carried.into || isMoved) this.host.onPutDown(carried.cell, carried.into, carry.keys);
  }

  cancelCarry(): void {
    const { carry } = this;
    this.carry = null;
    if (carry) this.selectKey(carry.key);
  }

  override onFocus(lastInput: InputEvent | null): void {
    this.cancelCarry();
    super.onFocus(lastInput);
  }

  override async handleInput(event: InputEvent, ctx: LayerContext): Promise<void> {
    if (this.carry) this.handleCarryInput(event, this.carry);
    else await super.handleInput(event, ctx);
  }

  /** While something is carried, a touch is the click it falls back to, which puts it down. */
  override async hitTest(x: number, y: number, ctx: LayerContext): Promise<boolean> {
    return !this.carry && await super.hitTest(x, y, ctx);
  }

  private cells(): readonly T[] {
    const cells = this.host.items();
    if (!this.carry) return cells;
    const place = new Map(this.carry.keys.map((key, index) => [key, index]));
    const placeOf = (cell: T) => place.get(cell.key) ?? cells.length;
    return cells.slice().sort((a, b) => placeOf(a) - placeOf(b));
  }

  private find(key: string | undefined): T | null {
    return this.cells().find((cell) => cell.key === key) ?? null;
  }

  private describeCell(cell: T, selected: boolean): IconGridCell {
    const described = this.host.describe(cell, selected);
    if (this.carry?.key !== cell.key) return described;
    return this.carry.into ? { ...described, labelValue: VACATED_LABEL_VALUE }
      : { ...described, labelValue: LIFTED_LABEL_VALUE, lifted: true };
  }

  private handleCarryInput(event: InputEvent, carry: Carry): void {
    switch (event.type) {
      case "scroll-up":
      case "swipe-left":
        return this.step(carry, -1);
      case "scroll-down":
      case "swipe-right":
        return this.step(carry, 1);
      case "swipe-up":
        return this.step(carry, -this.columns);
      case "swipe-down":
        return this.step(carry, this.columns);
      case "click":
        return this.putDown();
      case "double-click":
        return this.cancelCarry();
      default:
    }
  }

  /** Move what is carried by a number of places, a whole row's worth being one row up or down. */
  private step(carry: Carry, step: number): void {
    const cells = this.cells();
    const last = cells.length - 1;
    const own = cells.findIndex((cell) => cell.key === carry.key);
    // Gone from this grid meanwhile: the assistant can move apps too.
    if (own < 0) return this.cancelCarry();
    const over = cells.findIndex((cell) => cell.key === carry.into?.key);
    const at = over >= 0 ? over : own;
    let target = at + step;
    if (over >= 0 && step === carry.into!.step) target = over;
    else if (target > last && Math.floor(at / this.columns) < Math.floor(last / this.columns)) target = last;
    const cell = cells[target];
    if (!cell) {
      this.bounce(step < 0 ? -1 : 1);
      return;
    }
    if (target === own || (target !== over && this.host.canPutInto?.(cells[own]!, cell))) {
      carry.into = target === own ? null : { key: cell.key, step };
      this.stepTo(target);
      return;
    }
    carry.into = null;
    carry.keys = cells.map(({ key }) => key).filter((key) => key !== carry.key);
    carry.keys.splice(target, 0, carry.key);
    this.itemMoved(own, target);
  }
}
