import { GridSeed, planMove, validSource } from "./price-grid.mjs";

export class PointFigureEngine {
  columns = [];
  boxCount = 0;
  lastTime = -Infinity;
  end = 0;

  constructor(settings) {
    this.settings = { ...settings };
    this.seed = new GridSeed(this.settings);
  }

  get grid() { return this.seed.grid; }

  advance(candle) {
    if (candle.time <= this.lastTime || !validSource(candle)) return false;
    if (!this.grid) {
      this.seed.consume(candle);
      this.lastTime = candle.time;
      return false;
    }
    let column = this.columns.at(-1);
    const move = planMove(this.grid, candle, this.end, column?.direction ?? 0, this.settings);
    if (move) {
      const count = Math.abs(move.end - this.end);
      if (this.boxCount + count > this.settings.maxUnits) {
        throw new RangeError("Box limit reached. Increase the limit or use larger boxes.");
      }
      const first = this.end + move.direction;
      if (move.direction !== column?.direction) {
        column = { direction: move.direction, startTime: candle.time, firstIndex: first, boxes: [] };
        this.columns.push(column);
      }
      for (let index = first; index !== move.end + move.direction; index += move.direction) {
        column.boxes.push({ index, price: this.grid.level(index), sourceTime: candle.time });
      }
      column.lastIndex = move.end;
      column.endTime = candle.time;
      this.end = move.end;
      this.boxCount += count;
    }
    this.lastTime = candle.time;
    return !!move;
  }
}
