import React, { useId } from 'react';

const HEX_POINTS = '256,36 446,146 446,366 256,476 66,366 66,146';

function HexBase({ clipId, children }) {
  return (
    <>
      <defs>
        <clipPath id={clipId}>
          <polygon points={HEX_POINTS} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <polygon points={HEX_POINTS} fill="#111317" />
        <polygon points="66,146 210,256 66,366" fill="#10B981" />
        <polygon points="446,146 302,256 446,366" fill="#10B981" />
        <path
          d="M 256 36 L 446 146 L 446 196 L 368 240 L 256 176 L 166 228 L 256 280 L 200 312 L 66 234 L 66 146 Z"
          fill="#F8FAFC"
          stroke="#111317"
          strokeWidth="14"
          strokeLinejoin="miter"
        />
        <path
          d="M 256 476 L 66 366 L 66 316 L 144 272 L 256 336 L 346 284 L 256 232 L 312 200 L 446 278 L 446 366 Z"
          fill="#F8FAFC"
          stroke="#111317"
          strokeWidth="14"
          strokeLinejoin="miter"
        />
        {children}
      </g>
    </>
  );
}

export function SNoteIcon({ size = 24, className = '', title = 'S-Note' }) {
  const uid = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      shapeRendering="geometricPrecision"
      className={className}
      role="img"
      aria-label={title}
    >
      <HexBase clipId={`s-note-${uid}`}>
        <polygon
          points="146,184 256,196 366,184 366,336 256,348 146,336"
          fill="#10B981"
          stroke="#111317"
          strokeWidth="14"
          strokeLinejoin="miter"
        />
        <polygon
          points="168,166 252,186 252,320 168,308"
          fill="#F8FAFC"
          stroke="#111317"
          strokeWidth="12"
          strokeLinejoin="miter"
        />
        <polygon
          points="344,166 260,186 260,320 344,308"
          fill="#F8FAFC"
          stroke="#111317"
          strokeWidth="12"
          strokeLinejoin="miter"
        />
      </HexBase>
    </svg>
  );
}

export function SPadIcon({ size = 24, className = '', title = 'S-Pad' }) {
  const uid = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      shapeRendering="geometricPrecision"
      className={className}
      role="img"
      aria-label={title}
    >
      <HexBase clipId={`s-pad-${uid}`}>
        <rect
          x="172"
          y="162"
          width="168"
          height="196"
          fill="#F8FAFC"
          stroke="#111317"
          strokeWidth="14"
          strokeLinejoin="miter"
        />
        <rect x="198" y="144" width="14" height="34" fill="#111317" />
        <rect x="232" y="144" width="14" height="34" fill="#111317" />
        <rect x="266" y="144" width="14" height="34" fill="#111317" />
        <rect x="300" y="144" width="14" height="34" fill="#111317" />
        <rect x="200" y="206" width="112" height="14" fill="#111317" />
        <rect x="200" y="238" width="112" height="14" fill="#111317" />
        <rect x="200" y="270" width="74" height="14" fill="#111317" />
        <g transform="translate(328, 286) rotate(45)">
          <polygon
            points="-16,-78 16,-78 16,44 0,80 -16,44"
            fill="#111317"
            stroke="#F8FAFC"
            strokeWidth="10"
            strokeLinejoin="miter"
          />
          <rect x="-12" y="-74" width="24" height="18" fill="#10B981" />
        </g>
      </HexBase>
    </svg>
  );
}

export function SVocabIcon({ size = 24, className = '', title = 'S-Vocab' }) {
  const uid = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      shapeRendering="geometricPrecision"
      className={className}
      role="img"
      aria-label={title}
    >
      <HexBase clipId={`s-vocab-${uid}`}>
        <polygon
          points="256,196 328,358 290,358 276,322 236,322 222,358 184,358"
          fill="#111317"
          stroke="#F8FAFC"
          strokeWidth="10"
          strokeLinejoin="miter"
        />
        <polygon points="256,248 242,292 270,292" fill="#10B981" />
        <polygon
          points="256,126 346,166 256,206 166,166"
          fill="#111317"
          stroke="#F8FAFC"
          strokeWidth="10"
          strokeLinejoin="miter"
        />
        <rect x="330" y="166" width="10" height="44" fill="#10B981" />
        <polygon points="326,210 344,210 348,236 322,236" fill="#10B981" />
      </HexBase>
    </svg>
  );
}
