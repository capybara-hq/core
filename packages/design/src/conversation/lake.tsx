// Fixed positions keep the sky stable during hydration, typing and theme changes.
const stars = Array.from({ length: 56 }, (_, i) => ({
  left: `${(i * 137.142 + 8) % 99}%`,
  top: `${(i * i * 3.81 + 17 * i + 12) % 91}%`,
  opacity: 0.24 + ((i * 47) % 64) / 100,
}));

export function Lake() {
  return (
    <div className="cb-lake" data-part="lake" aria-hidden="true">
      <div className="cb-lake-shore" />
    </div>
  );
}

export function LakeSky() {
  return (
    <div className="cb-lake-sky" aria-hidden="true">
      <div className="cb-lake-moon" />
      <div className="cb-lake-stars">
        {stars.map((style) => (
          <i key={style.left} style={style} />
        ))}
      </div>
    </div>
  );
}
