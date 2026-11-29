const EVENT_EPOCH = 946684800;
export const eventTime = (index) => EVENT_EPOCH + index;
export const eventIndex = (time) => time - EVENT_EPOCH;

export function eventRow(type, record, index) {
  const time = eventTime(index);
  if (type === "renko") {
    return { time, record, first: record.openIndex, last: record.closeIndex, padding: 0 };
  }
  return { time, record, first: record.firstIndex, last: record.lastIndex, padding: 0.5 };
}

// Y coordinates are grid indices. A linear index axis is geometric in price
// for percentage settings and linear in price for an absolute size.
export class EventSeries {
  constructor(type, settings, gridColor) {
    this.type = type;
    this.settings = settings;
    this.gridColor = gridColor;
  }

  defaultOptions() { return LightweightCharts.customSeriesDefaultOptions; }
  isWhitespace(row) { return !row.record; }

  priceValueBuilder({ first, last, padding }) {
    return [Math.min(first, last) - padding, Math.max(first, last) + padding, last];
  }

  update(data) { this.data = data; }
  renderer() { return this; }

  draw(target, y) {
    const data = this.data;
    if (!data?.visibleRange) return;
    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      const origin = y(0), step = y(0) - y(1);
      if (origin === null || !Number.isFinite(step) || step <= 0) return;
      const { from, to } = data.visibleRange;
      const bottom = Math.floor((origin - mediaSize.height) / step);
      const top = Math.ceil(origin / step);
      const width = Math.max(1, data.barSpacing * 0.88);
      context.save();
      if (this.type === "point-figure" && this.settings.grid) {
        const stride = Math.max(1, Math.ceil(10 / step));
        context.beginPath();
        context.strokeStyle = this.gridColor();
        context.lineWidth = 1;
        for (let row = Math.ceil(bottom / stride) * stride; row <= top; row += stride) {
          const line = Math.round(origin - row * step) + 0.5;
          context.moveTo(0, line);
          context.lineTo(mediaSize.width, line);
        }
        context.stroke();
      }
      for (let i = from; i < to; i++) {
        const { x, originalData } = data.bars[i];
        if (!originalData.record) continue;
        const { first, last, record } = originalData;
        const color = record.direction === 1 ? this.settings.up : this.settings.down;
        if (this.type === "renko") {
          const upper = origin - Math.max(first, last) * step;
          context.fillStyle = context.strokeStyle = color;
          if (record.provisional) {
            context.globalAlpha = 0.7;
            context.setLineDash([3, 2]);
            context.strokeRect(x - width / 2, upper, width, Math.max(1, step));
            context.setLineDash([]);
            context.globalAlpha = 1;
          } else {
            context.fillRect(x - width / 2, upper + 0.5, width, Math.max(1, step - 1));
          }
          continue;
        }
        const radius = Math.max(0.5, Math.min(width, step) * 0.40);
        context.lineWidth = Math.max(0.65, Math.min(2, radius * 0.35));
        context.strokeStyle = color;
        context.beginPath();
        for (let index = Math.max(bottom, Math.min(first, last)); index <= Math.min(top, Math.max(first, last)); index++) {
          const cy = origin - index * step;
          if (record.direction === 1) {
            context.moveTo(x - radius, cy - radius);
            context.lineTo(x + radius, cy + radius);
            context.moveTo(x - radius, cy + radius);
            context.lineTo(x + radius, cy - radius);
          } else {
            context.moveTo(x + radius, cy);
            context.arc(x, cy, radius, 0, Math.PI * 2);
          }
        }
        context.stroke();
      }
      context.restore();
    });
  }
}
