const P = {
  capture: "M4 5h16v14H4zM4 13h5l1 3h4l1-3h5", copy: "M9 9h11v11H9zM5 15H4V4h11v1", track: "M4 19V5M4 19h16M8 15l4-5 3 3 5-7",
  shield: "M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z", bell: "M6 16V11a6 6 0 0112 0v5l2 2H4zM10 21h4",
  home: "M4 11l8-7 8 7v9H4z", list: "M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1", check: "M4 12l5 5L20 6",
  lock: "M6 11h12v10H6zM8 11V8a4 4 0 018 0v3", out: "M10 5H5v14h5M14 8l4 4-4 4M18 12H9",
};
export default function Icon({ name }) {
  return <svg className="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={P[name]} /></svg>;
}
