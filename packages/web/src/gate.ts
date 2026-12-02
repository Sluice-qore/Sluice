/**
 * The landing page's centrepiece: value pours toward a gate, piles up against it, and only a
 * metered trickle passes the opening, a few particles a second, the way Sluice's budget pays exits.
 */
export function runGate(canvas: HTMLCanvasElement, active: () => boolean) {
  const ctx = canvas.getContext("2d")!;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let w = 0;
  let h = 0;

  interface P {
    x: number;
    y: number;
    vx: number;
    vy: number;
    size: number;
    alpha: number;
    through: boolean;
  }
  let ps: P[] = [];
  const gateX = () => w * 0.56;
  const spawn = (anywhere = false): P => ({
    x: anywhere ? Math.random() * gateX() : -Math.random() * w * 0.25,
    y: h * (0.5 + (Math.random() - 0.5) * 0.95),
    vx: 0.5 + Math.random() * 1.3,
    vy: 0,
    size: Math.random() * 1.7 + 0.4,
    alpha: Math.random() * 0.55 + 0.2,
    through: false,
  });

  const resize = () => {
    const dpr = Math.min(devicePixelRatio, 2);
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ps = Array.from({ length: Math.round(Math.min(1600, (w * h) / 700)) }, () => spawn(true));
  };
  resize();
  addEventListener("resize", resize);

  let quota = 0;
  const frame = () => {
    if (active()) {
      const cx = gateX();
      const cy = h * 0.5;
      const gap = Math.max(6, h * 0.03);
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "rgba(4, 5, 7, 0.26)";
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = "lighter";
      quota = Math.min(quota + 0.3, 2);
      for (const p of ps) {
        if (p.through) {
          p.vy += (cy - p.y) * 0.0015;
        } else {
          // Drawn loosely toward the opening, so the flood piles up against the whole gate.
          p.vy += (cy - p.y) * 0.00012 + (Math.random() - 0.5) * 0.09;
          p.vx += 0.01;
          if (p.x > cx - 12) {
            if (Math.abs(p.y - cy) < gap && quota >= 1) {
              p.through = true;
              quota -= 1;
              p.vx = 2.4 + Math.random();
              p.vy *= 0.2;
            } else {
              p.x = cx - 13;
              p.vx = -Math.abs(p.vx) * 0.35 - Math.random() * 0.6;
              p.vy += (Math.random() - 0.5) * 2.2;
            }
          }
          p.vx *= 0.985;
          p.vy *= 0.97;
        }
        p.x += p.vx;
        p.y += p.vy;
        if (p.x > w + 10 || p.y < -30 || p.y > h + 30) Object.assign(p, spawn());
        ctx.fillStyle = p.through ? `rgba(103, 232, 249, ${p.alpha + 0.25})` : `rgba(226, 232, 240, ${p.alpha * 0.75})`;
        ctx.fillRect(p.x, p.y, p.size, p.size);
      }
      ctx.globalCompositeOperation = "source-over";
      ctx.shadowColor = "rgba(103, 232, 249, 0.9)";
      ctx.shadowBlur = 22;
      ctx.fillStyle = "#e6fbff";
      ctx.fillRect(cx - 1.5, h * 0.14, 3, cy - gap - h * 0.14);
      ctx.fillRect(cx - 1.5, cy + gap, 3, h * 0.86 - cy - gap);
      ctx.shadowBlur = 0;
    }
    if (!still) requestAnimationFrame(frame);
  };
  if (still) for (let i = 0; i < 240; i++) frame();
  frame();
}
