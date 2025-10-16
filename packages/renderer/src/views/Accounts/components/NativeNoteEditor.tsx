import React, { useCallback, useEffect, useRef } from 'react';

interface NativeNoteEditorProps {
  id: string | number;
  value: string;
  placeholder?: string;
  onSave: (val: string) => void;
  onEditingChange?: (editing: boolean) => void;
}

const NativeNoteEditor: React.FC<NativeNoteEditorProps> = ({
  value,
  placeholder = '点击编辑备注',
  onSave,
  onEditingChange,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const isEditingRef = useRef(false);

  const setEditing = useCallback(
    (editing: boolean) => {
      if (isEditingRef.current === editing) return;
      isEditingRef.current = editing;
      onEditingChange?.(editing);
    },
    [onEditingChange],
  );

  const exitEdit = useCallback(() => {
    if (!isEditingRef.current) return;

    const input = inputRef.current;
    setEditing(false);

    if (input) {
      onSave(input.value);
      input.style.backgroundColor = 'transparent';
      input.style.border = 'none';
      input.blur();
    }
  }, [onSave, setEditing]);

  useEffect(() => {
    const input = inputRef.current;
    if (input && !isEditingRef.current) {
      input.value = value;
    }
  }, [value]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        isEditingRef.current &&
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        exitEdit();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [exitEdit]);

  useEffect(() => {
    return () => {
      if (isEditingRef.current) {
        setEditing(false);
      }
    };
  }, [setEditing]);

  const handleFocus = () => {
    const input = inputRef.current;
    setEditing(true);
    if (input) {
      input.style.backgroundColor = '#fff';
      input.style.border = '1px solid #d9d9d9';
      input.focus();
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      exitEdit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (inputRef.current) {
        inputRef.current.value = value;
      }
      exitEdit();
    }
  };

  return (
    <div ref={containerRef} style={{ display: 'inline-block', width: '100%' }}>
      <input
        ref={inputRef}
        type="text"
        placeholder={placeholder}
        defaultValue={value}
        onFocus={handleFocus}
        onKeyDown={handleKeyDown}
        style={{
          maxWidth: '300px',
          minWidth: 0,
          height: '24px',
          fontSize: '12px',
          border: 'none',
          boxShadow: 'none',
          backgroundColor: 'transparent',
          padding: '0 4px',
          outline: 'none',
          fontFamily: 'inherit',
          width: '100%',
        }}
      />
    </div>
  );
};

export default NativeNoteEditor;
