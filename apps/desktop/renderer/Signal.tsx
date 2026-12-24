import { memo } from 'react'

export function Mark() {
  return <svg className="mark" viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="mark" x1="0" x2="1" y1="0" y2=".2">
        <stop stopColor="#6edaff"/><stop offset=".52" stopColor="#86a2ff"/><stop offset="1" stopColor="#b099ff"/>
      </linearGradient>
    </defs>
    <path d="M4 26V12c0-5 5-6.6 8-2.6L24 26.6c3 4 8 2.4 8-2.6V10" stroke="url(#mark)" strokeWidth="5.6" strokeLinecap="round"/>
    <path d="M12 27v-7M24 16V9" stroke="url(#mark)" strokeWidth="4.2" strokeLinecap="round"/>
  </svg>
}

// A vector identity for the different operator states, not a simulated audio meter.
const strands = Array.from({ length: 68 }, (_, i) => {
  const t = i / 67
  const arc = Math.sin(t * Math.PI)
  return `M0 112 C110 112 136 ${110 + t * 18} 221 ${96 + t * 28}
    C297 ${80 + t * 53} ${302 + 57 * t} ${194 - t * 147} ${379 + 23 * t} ${122 - 79 * t + 24 * arc}
    C${414 + 53 * t} ${40 - t * 62} ${459 + 34 * t} ${4 + t * 248} ${514 + t * 38} ${95 + t * 69 - arc * 36}
    S${608 + 22 * t} ${147 - t * 137} ${681 + 21 * t} ${111 - t * 18}
    C765 ${86 + t * 37} 785 112 900 112`
})

export const Signal = memo(function Signal({ active }: { active: boolean }) {
  return <div className={`signal${active ? ' signal-active' : ''}`} aria-hidden="true">
    <svg viewBox="0 0 900 220" fill="none">
      <defs>
        <linearGradient id="spectrum">
          <stop stopColor="#31adff" stopOpacity="0"/>
          <stop offset=".2" stopColor="#45c6ff"/>
          <stop offset=".38" stopColor="#608cff"/>
          <stop offset=".52" stopColor="#c3ccff"/>
          <stop offset=".66" stopColor="#a182ff"/>
          <stop offset=".83" stopColor="#7764ff"/>
          <stop offset="1" stopColor="#7186ff" stopOpacity="0"/>
        </linearGradient>
        <filter id="bloom" x="-20%" y="-70%" width="140%" height="240%">
          <feGaussianBlur stdDeviation="8"/>
        </filter>
      </defs>
      <g stroke="url(#spectrum)" filter="url(#bloom)" opacity=".48">
        {[0, 8, 25, 52, 59, 65].map(i => <path d={strands[i]} key={i} strokeWidth="4"/>)}
      </g>
      <g stroke="url(#spectrum)">
        {strands.map((d, i) => <path key={i} d={d} strokeWidth={i % 11 === 0 ? 1.35 : .75}
          opacity={.25 + .5 * Math.pow(Math.abs(i - 33.5) / 33.5, 3)}/>)}
      </g>
    </svg>
  </div>
})
