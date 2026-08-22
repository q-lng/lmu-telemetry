import { useEffect, useMemo, useRef, useState } from 'react';
import { COUNTRY_LIST } from '../countries';
import { Flag } from './flags';

interface Props {
  value: string; // ISO 3166-1 alpha-2 code, may be empty
  onChange: (code: string) => void;
  placeholder?: string;
  disabled?: boolean;
}

/** Searchable country picker — typing filters by name or code (e.g. "belg" or
 * "be" both find Belgium), same click-outside/Escape popover pattern as
 * ColorPicker. Replaces a raw 2-letter text input the admin had to already
 * know the ISO code for. `onChange` only fires on an actual pick, not per
 * keystroke, so callers can treat it the same as any other discrete field
 * (e.g. autosave-on-select instead of autosave-on-blur). */
export function CountryPicker({ value, onChange, placeholder, disabled }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(false);
        setQuery('');
      }
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const matches = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return COUNTRY_LIST.slice(0, 8);
    return COUNTRY_LIST.filter((c) => c.name.toLowerCase().includes(trimmed) || c.code.toLowerCase().includes(trimmed)).slice(0, 8);
  }, [query]);

  const current = COUNTRY_LIST.find((c) => c.code === value.toUpperCase());

  function pick(code: string) {
    onChange(code);
    setQuery('');
    setOpen(false);
  }

  return (
    <div className="country-picker-wrap" ref={wrapRef}>
      <div className="country-picker-input-row">
        {value && <Flag country={value} size={16} />}
        <input
          value={open ? query : (current?.name ?? value)}
          disabled={disabled}
          placeholder={placeholder}
          onFocus={() => {
            setOpen(true);
            setQuery('');
          }}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {open && (
        <div className="country-picker-dropdown">
          {matches.length === 0 ? (
            <div className="country-picker-empty">No match</div>
          ) : (
            matches.map((c) => (
              <button type="button" key={c.code} className="country-picker-option" onClick={() => pick(c.code)}>
                <Flag country={c.code} size={14} />
                <span>{c.name}</span>
                <span className="country-picker-code">{c.code}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
