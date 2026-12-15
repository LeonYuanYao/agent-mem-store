// SVG/HTML chart primitives. Charts size themselves to their container and redraw on resize.
// Colors come from CSS variables so light and dark themes stay consistent.

import { h, s, mount } from "./dom.js";
import { hideTooltip, showTooltip } from "./ui.js";
import { num, shortDate } from "./format.js";

/** Wraps a draw(width) function in a container that redraws when its width changes. */
function responsive(draw, className = "chart-host") {
  const host = h("div", { class: className, style: { width: "100%" } });
  let lastWidth = 0;
  const observer = new ResizeObserver((entries) => {
    const width = Math.floor(entries[0]?.contentRect.width ?? 0);
    if (width > 0 && Math.abs(width - lastWidth) > 4) {
      lastWidth = width;
      mount(host, draw(width));
    }
    if (!host.isConnected) observer.disconnect();
  });
  observer.observe(host);
  return host;
}

function niceMax(value) {
  if (value <= 0) return 1;
  const exponent = 10 ** Math.floor(Math.log10(value));
  const fraction = value / exponent;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * exponent;
}

function ticks(max, count = 4) {
  return Array.from({ length: count + 1 }, (_, index) => (max / count) * index);
}

function tickLabel(value, format) {
  if (format) return format(value);
  if (value >= 1000) return `${Number((value / 1000).toFixed(1))}k`;
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * Bars over a category axis (usually days), optionally stacked.
 * options: { labels: string[], series: [{ label, color, values: number[] }], stacked = true,
 *            height = 200, formatX = shortDate, formatY, onClick(index), tooltip(index) }
 */
export function bars(options) {
  const { labels, series, stacked = true, height = 200, formatX = shortDate, formatY, onClick, tooltip } = options;
  return responsive((width) => {
    const margin = { top: 10, right: 8, bottom: 24, left: 36 };
    const innerWidth = Math.max(40, width - margin.left - margin.right);
    const innerHeight = height - margin.top - margin.bottom;
    const totals = labels.map((_, index) => stacked
      ? series.reduce((sum, item) => sum + (item.values[index] ?? 0), 0)
      : Math.max(0, ...series.map((item) => item.values[index] ?? 0)));
    const max = niceMax(Math.max(0, ...totals));
    const band = innerWidth / Math.max(1, labels.length);
    const gap = Math.min(6, band * 0.25);
    const groupWidth = Math.min(band - gap, 36);
    const inset = (band - groupWidth) / 2;
    const y = (value) => innerHeight - (value / max) * innerHeight;
    const svg = s("svg", { class: "chart", width, height, viewBox: `0 0 ${width} ${height}`, role: "img" });
    const root = s("g", { transform: `translate(${margin.left},${margin.top})` });
    svg.appendChild(root);
    const grid = s("g", { class: "grid" });
    for (const tick of ticks(max)) {
      grid.appendChild(s("line", { x1: 0, x2: innerWidth, y1: y(tick), y2: y(tick) }));
      root.appendChild(s("text", { x: -6, y: y(tick) + 3.5, "text-anchor": "end" }, tickLabel(tick, formatY)));
    }
    root.insertBefore(grid, root.firstChild);
    const labelEvery = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor(innerWidth / 46))));
    labels.forEach((labelValue, index) => {
      const x0 = index * band + inset;
      let base = 0;
      series.forEach((item, seriesIndex) => {
        const value = item.values[index] ?? 0;
        if (value <= 0) return;
        if (stacked) {
          root.appendChild(s("rect", {
            class: "bar", x: x0, width: Math.max(1, groupWidth), y: y(base + value),
            height: Math.max(0.5, y(base) - y(base + value)), fill: item.color, rx: 1
          }));
          base += value;
        } else {
          const each = groupWidth / series.length;
          root.appendChild(s("rect", {
            class: "bar", x: x0 + seriesIndex * each, width: Math.max(1, each - 1), y: y(value),
            height: Math.max(0.5, innerHeight - y(value)), fill: item.color, rx: 1
          }));
        }
      });
      if (index % labelEvery === 0) {
        root.appendChild(s("text", { x: x0 + groupWidth / 2, y: innerHeight + 16, "text-anchor": "middle" }, formatX(labelValue)));
      }
      const hit = s("rect", { class: "hit", x: index * band, y: 0, width: band, height: innerHeight });
      hit.addEventListener("mousemove", (event) => showTooltip(event, tooltip ? tooltip(index) : defaultTooltip(labelValue, series, index, formatX)));
      hit.addEventListener("mouseleave", hideTooltip);
      if (onClick) hit.addEventListener("click", () => onClick(index));
      root.appendChild(hit);
    });
    root.appendChild(s("line", { class: "axis", x1: 0, x2: innerWidth, y1: innerHeight, y2: innerHeight, stroke: "var(--line-strong)" }));
    return svg;
  });
}

function defaultTooltip(labelValue, series, index, formatX) {
  return [
    h("div", { class: "tooltip__title" }, formatX(labelValue)),
    ...series.map((item) => h("div", null, `${item.label}：${num(item.values[index] ?? 0)}`))
  ];
}

/**
 * Lines over a category axis.
 * options: { labels, series: [{ label, color, values (null = gap) }], height = 200, formatX, formatY, yMax }
 */
export function lines(options) {
  const { labels, series, height = 200, formatX = shortDate, formatY, yMax } = options;
  return responsive((width) => {
    const margin = { top: 10, right: 12, bottom: 24, left: 40 };
    const innerWidth = Math.max(40, width - margin.left - margin.right);
    const innerHeight = height - margin.top - margin.bottom;
    const values = series.flatMap((item) => item.values.filter((value) => value !== null && value !== undefined));
    const max = yMax ?? niceMax(Math.max(0, ...values));
    const step = labels.length > 1 ? innerWidth / (labels.length - 1) : innerWidth;
    const x = (index) => (labels.length > 1 ? index * step : innerWidth / 2);
    const y = (value) => innerHeight - (value / max) * innerHeight;
    const svg = s("svg", { class: "chart", width, height, viewBox: `0 0 ${width} ${height}`, role: "img" });
    const root = s("g", { transform: `translate(${margin.left},${margin.top})` });
    svg.appendChild(root);
    const grid = s("g", { class: "grid" });
    for (const tick of ticks(max)) {
      grid.appendChild(s("line", { x1: 0, x2: innerWidth, y1: y(tick), y2: y(tick) }));
      root.appendChild(s("text", { x: -6, y: y(tick) + 3.5, "text-anchor": "end" }, tickLabel(tick, formatY)));
    }
    root.insertBefore(grid, root.firstChild);
    for (const item of series) {
      let path = "";
      item.values.forEach((value, index) => {
        if (value === null || value === undefined) return;
        const previous = item.values[index - 1];
        path += `${path === "" || previous === null || previous === undefined ? "M" : "L"}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
      });
      root.appendChild(s("path", { d: path, fill: "none", stroke: item.color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    }
    const labelEvery = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor(innerWidth / 46))));
    labels.forEach((labelValue, index) => {
      if (index % labelEvery === 0) root.appendChild(s("text", { x: x(index), y: innerHeight + 16, "text-anchor": "middle" }, formatX(labelValue)));
    });
    const marker = s("line", { x1: 0, x2: 0, y1: 0, y2: innerHeight, stroke: "var(--line-strong)", visibility: "hidden" });
    root.appendChild(marker);
    const hit = s("rect", { class: "hit", x: 0, y: 0, width: innerWidth, height: innerHeight });
    hit.addEventListener("mousemove", (event) => {
      const box = hit.getBoundingClientRect();
      const index = Math.max(0, Math.min(labels.length - 1, Math.round(((event.clientX - box.left) / box.width) * (labels.length - 1))));
      marker.setAttribute("x1", String(x(index)));
      marker.setAttribute("x2", String(x(index)));
      marker.setAttribute("visibility", "visible");
      showTooltip(event, [
        h("div", { class: "tooltip__title" }, formatX(labels[index])),
        ...series.map((item) => h("div", null, `${item.label}：${item.values[index] === null || item.values[index] === undefined ? "—" : tickLabel(item.values[index], formatY)}`))
      ]);
    });
    hit.addEventListener("mouseleave", () => {
      marker.setAttribute("visibility", "hidden");
      hideTooltip();
    });
    root.appendChild(hit);
    return svg;
  });
}

/** Horizontal bars in HTML: items [{ label, value, color?, href?, title? }]. */
export function hbars(items, { format = num, max } = {}) {
  const top = max ?? Math.max(1, ...items.map((item) => item.value));
  return h("div", { class: "hbars" }, items.map((item) => {
    const content = [
      h("span", { class: "hbar__label", title: item.title ?? item.label }, item.label),
      h("span", { class: "hbar__track" }, h("span", {
        class: "hbar__fill",
        style: { width: `${Math.max(item.value > 0 ? 1.5 : 0, (item.value / top) * 100)}%`, background: item.color ?? "var(--azurite)" }
      })),
      h("span", { class: "hbar__value" }, format(item.value))
    ];
    return item.href ? h("a", { class: "hbar", href: item.href }, content) : h("div", { class: "hbar" }, content);
  }));
}

/** A single bar split by share: parts [{ label, value, color }]. */
export function proportion(parts) {
  const total = parts.reduce((sum, part) => sum + part.value, 0) || 1;
  return h("div", { class: "proportion", role: "img", "aria-label": parts.map((part) => `${part.label} ${part.value}`).join("，") },
    parts.filter((part) => part.value > 0).map((part) => {
      const node = h("span", { class: "proportion__part", style: { width: `${(part.value / total) * 100}%`, background: part.color } });
      node.addEventListener("mousemove", (event) => showTooltip(event, `${part.label}：${num(part.value)}（${((part.value / total) * 100).toFixed(1)}%）`));
      node.addEventListener("mouseleave", hideTooltip);
      return node;
    }));
}

export function legend(items) {
  return h("div", { class: "legend" }, items.map((item) => h("span", { class: "legend__item" },
    h("span", { class: "legend__swatch", style: { background: item.color } }),
    item.value === undefined ? item.label : `${item.label} ${num(item.value)}`)));
}

/** Small inline trend line. */
export function sparkline(values, { color = "var(--azurite)", width = 120, height = 28 } = {}) {
  const max = Math.max(1, ...values);
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const points = values.map((value, index) => `${(index * step).toFixed(1)},${(height - 2 - (value / max) * (height - 4)).toFixed(1)}`);
  return s("svg", { width, height, viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true" },
    s("polyline", { points: points.join(" "), fill: "none", stroke: color, "stroke-width": 1.6, "stroke-linejoin": "round" }));
}

/** Bins numeric values into a histogram rendered with bars(). */
export function histogram(values, { bins = 12, color = "var(--azurite)", formatBin, height = 180, max } = {}) {
  const top = max ?? Math.max(...values, 1);
  const width = top / bins;
  const counts = new Array(bins).fill(0);
  for (const value of values) counts[Math.min(bins - 1, Math.floor(value / width))] += 1;
  const labels = counts.map((_, index) => index * width);
  const format = formatBin ?? ((value) => tickLabel(value));
  return bars({
    labels, height, series: [{ label: "数量", color, values: counts }],
    formatX: format,
    tooltip: (index) => [h("div", { class: "tooltip__title" }, `${format(labels[index])} – ${format(labels[index] + width)}`), h("div", null, `${num(counts[index])} 次`)]
  });
}
