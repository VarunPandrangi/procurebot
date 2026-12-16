import { useEffect, useRef } from 'react';
import './assembly-stage.css';

export default function AssemblyStage({ step = 0, className = '' }) {
  const stage = useRef(null);
  const pose = useRef(step);

  useEffect(() => { pose.current = step; }, [step]);

  useEffect(() => {
    const host = stage.current;
    let dispose;
    let cancelled = false;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      import('./assembly-scene.js').then(({ mountAssembly }) => {
        if (!cancelled) dispose = mountAssembly(host, () => pose.current);
      }).catch(() => {
        // The static artwork remains available when WebGL cannot start.
      });
    });
    observer.observe(host);
    return () => {
      cancelled = true;
      observer.disconnect();
      dispose?.();
    };
  }, []);

  return <div className={`assembly-stage ${className}`} aria-hidden="true" ref={stage} />;
}
