/**
 * Any JSON value as a collapsible, colour-coded tree. Text only: every value is a React text node, never HTML.
 * Large arrays and objects start collapsed below the first two levels.
 */
import { useState } from 'react';
import { Icon } from './Icon.tsx';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const MAX_STRING = 2000;

function Scalar({ value }: { value: Json }) {
  if (value === null) return <span className="json__literal">null</span>;
  if (typeof value === 'boolean') return <span className="json__literal">{String(value)}</span>;
  if (typeof value === 'number') return <span className="json__number">{String(value)}</span>;
  if (typeof value === 'string') {
    const shown = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
    return <span className="json__string">{JSON.stringify(shown)}</span>;
  }
  return null;
}

function Node({ name, value, depth }: { name?: string; value: Json; depth: number }) {
  const isArray = Array.isArray(value);
  const isObject = typeof value === 'object' && value !== null;
  const entries: Array<[string, Json]> = isObject
    ? isArray
      ? value.map((item, i) => [String(i), item])
      : Object.entries(value as Record<string, Json>)
    : [];
  const [open, setOpen] = useState(depth < 2 && entries.length <= 50);
  const label =
    name !== undefined ? (
      <>
        <span className="json__key">{JSON.stringify(name)}</span>
        <span className="json__punct">: </span>
      </>
    ) : null;
  if (!isObject)
    return (
      <li className="json__row">
        {label}
        <Scalar value={value} />
      </li>
    );
  const [openChar, closeChar] = isArray ? ['[', ']'] : ['{', '}'];
  return (
    <li className="json__row">
      <button type="button" className="json__toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        {label}
        <span className="json__punct">{openChar}</span>
        {!open && (
          <span className="json__summary">
            … {entries.length}
            <span className="json__punct"> {closeChar}</span>
          </span>
        )}
      </button>
      {open && (
        <>
          <ul className="json__children">
            {entries.map(([key, child]) => (
              <Node key={key} name={isArray ? undefined : key} value={child} depth={depth + 1} />
            ))}
          </ul>
          <span className="json__punct json__close">{closeChar}</span>
        </>
      )}
    </li>
  );
}

export function JsonViewer({ value, label }: { value: unknown; label: string }) {
  return (
    <div className="json" role="group" aria-label={label}>
      <ul className="json__root">
        <Node value={value as Json} depth={0} />
      </ul>
    </div>
  );
}
