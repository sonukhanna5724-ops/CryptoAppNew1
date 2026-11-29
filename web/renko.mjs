import { GridSeed, planMove, validSource } from "./price-grid.mjs";

export class RenkoEngine {
  bricks = [];
  lastTime = -Infinity;
  direction = 0;
  end = 0;

  constructor(settings) {
    this.settings = { ...settings };
    this.seed = new GridSeed(this.settings);
  }

  get grid() { return this.seed.grid; }

  plan(candle) {
    if (!this.grid || candle.time <= this.lastTime || !validSource(candle)) return null;
    const move = planMove(this.grid, candle, this.end, this.direction, this.settings);
    if (!move) return null;
    const skip = this.direction && move.direction !== this.direction ? this.settings.reversal - 1 : 0;
    const firstOpen = this.end + skip * move.direction;
    return { ...move, firstOpen, count: (move.end - firstOpen) * move.direction };
  }

  brick(openIndex, direction, sourceTime) {
    const closeIndex = openIndex + direction;
    return { direction, openIndex, closeIndex, open: this.grid.level(openIndex),
      close: this.grid.level(closeIndex), sourceTime };
  }

  advance(candle) {
    if (candle.time <= this.lastTime || !validSource(candle)) return false;
    if (!this.grid) {
      this.seed.consume(candle);
      this.lastTime = candle.time;
      return false;
    }
    const move = this.plan(candle);
    if (move) {
      if (this.bricks.length + move.count > this.settings.maxUnits) {
        throw new RangeError("Brick limit reached. Increase the limit or use larger bricks.");
      }
      for (let open = move.firstOpen; open !== move.end; open += move.direction) {
        this.bricks.push(this.brick(open, move.direction, candle.time));
      }
      this.end = move.end;
      this.direction = move.direction;
    }
    this.lastTime = candle.time;
    return !!move;
  }

  provisional(candle) {
    const move = this.plan(candle);
    return move && { ...this.brick(move.firstOpen, move.direction, candle.time), provisional: true };
  }
}
