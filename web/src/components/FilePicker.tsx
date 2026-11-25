import { useRef, type ReactElement, type ReactNode } from "react";

/**
 * The button that opens the file chooser (as « Ouvrir un .qxf » of the Library does): a real button, reached by Tab and
 * pressed by Enter or Space, opening a hidden file input. The input is emptied once read, so the same file can be chosen again.
 */
export function FilePicker({ accept, multiple, primary, disabled, describedBy, inputLabel, onFiles, children }: { accept: string; /** names the (hidden) file input for tools that reach it directly */ inputLabel?: string; multiple?: boolean; primary?: boolean; disabled?: boolean; describedBy?: string; onFiles: (files: File[]) => void; children: ReactNode }): ReactElement {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className={primary ? "primary" : undefined} disabled={disabled} aria-describedby={describedBy} onClick={() => input.current?.click()}>
        {children}
      </button>
      <input
        ref={input}
        aria-label={inputLabel}
        type="file"
        accept={accept}
        multiple={multiple}
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
}
