const icons = {
  pen: (
    <>
      <path d="M12 19l7-7 3 3-7 7-3-3z" />
      <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" />
      <path d="M2 2l7.5 7.5" />
      <circle cx="11" cy="11" r="1.2" />
    </>
  ),
  mono: (
    <>
      <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
      <path d="M14 6l4 4" />
    </>
  ),
  high: (
    <>
      <path d="M9 11l-6 6v3h9l3-3" />
      <path d="M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" />
    </>
  ),
  partial: (
    <>
      <path d="M7 21h13" />
      <path d="M5.5 13.5l7-7a2.5 2.5 0 0 1 3.5 0l3.5 3.5a2.5 2.5 0 0 1 0 3.5L12 21H7l-1.5-1.5a2.5 2.5 0 0 1 0-3.5z" />
      <circle cx="17.5" cy="17.5" r="2.2" strokeDasharray="2 1.5" />
    </>
  ),
  whole: (
    <>
      <path d="M5.5 13.5l7-7a2.5 2.5 0 0 1 3.5 0l3.5 3.5a2.5 2.5 0 0 1 0 3.5L12 21H7l-1.5-1.5a2.5 2.5 0 0 1 0-3.5z" />
      <path d="M3 21l18-18" strokeWidth="1.6" />
    </>
  ),
  lasso: (
    <>
      <path d="M7 22a5 5 0 0 1-2-4" />
      <path d="M3.3 14A6.8 6.8 0 0 1 2 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 0 1-5-1" />
      <circle cx="5" cy="18" r="2" />
    </>
  ),
};
export function Nib({ kind }: { kind: keyof typeof icons }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {icons[kind]}
    </svg>
  );
}
