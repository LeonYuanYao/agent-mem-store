// Tiny DOM helpers. Text is always inserted as text nodes, never as HTML.

const SVG_NS = "http://www.w3.org/2000/svg";

function append(parent, child) {
  if (child === null || child === undefined || child === false || child === true) return;
  if (Array.isArray(child)) {
    for (const item of child) append(parent, item);
    return;
  }
  if (child instanceof Node) {
    parent.appendChild(child);
    return;
  }
  parent.appendChild(document.createTextNode(String(child)));
}

function applyAttributes(element, attributes) {
  if (attributes === null || attributes === undefined) return;
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class" || key === "className") {
      const names = Array.isArray(value) ? value.filter(Boolean).join(" ") : String(value);
      if (names !== "") element.setAttribute("class", names);
    } else if (key === "style" && typeof value === "object") {
      for (const [property, styleValue] of Object.entries(value)) {
        if (styleValue === undefined || styleValue === null) continue;
        if (property.startsWith("--")) element.style.setProperty(property, String(styleValue));
        else element.style[property] = String(styleValue);
      }
    } else if (key === "dataset" && typeof value === "object") {
      for (const [name, dataValue] of Object.entries(value)) {
        if (dataValue !== undefined && dataValue !== null) element.dataset[name] = String(dataValue);
      }
    } else if (key.startsWith("on") && typeof value === "function") {
      element.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === "ref" && typeof value === "function") {
      value(element);
    } else if (value === true) {
      element.setAttribute(key, "");
    } else {
      element.setAttribute(key, String(value));
    }
  }
}

/** Creates an HTML element: h("a", { href, class: "x", onClick }, "text", child). */
export function h(tag, attributes, ...children) {
  const element = document.createElement(tag);
  applyAttributes(element, attributes);
  append(element, children);
  return element;
}

/** Creates an SVG element with the same calling convention as h(). */
export function s(tag, attributes, ...children) {
  const element = document.createElementNS(SVG_NS, tag);
  applyAttributes(element, attributes);
  append(element, children);
  return element;
}

export function clear(element) {
  while (element.firstChild) element.removeChild(element.firstChild);
  return element;
}

/** Replaces an element's children. */
export function mount(element, ...children) {
  clear(element);
  append(element, children);
  return element;
}

/** Debounces a function by `wait` milliseconds. */
export function debounce(fn, wait) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}
