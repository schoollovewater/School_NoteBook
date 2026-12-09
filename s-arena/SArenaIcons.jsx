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
        <polygon points="66,146 210,256 66,366" fill="#D91E2A" />
        <polygon points="446,146 302,256 446,366" fill="#D91E2A" />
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

export function SArenaIcon({ size = 24, className = '', title = 'S-ARENA' }) {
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
      <HexBase clipId={`s-arena-${uid}`}>
        <polygon
          points="256,184 316,214 304,292 256,330 208,292 196,214"
          fill="#D91E2A"
          stroke="#111317"
          strokeWidth="14"
          strokeLinejoin="miter"
        />
        <g stroke="#111317" strokeWidth="12" strokeLinejoin="miter">
          <polygon
            points="172,172 204,172 324,292 338,278 352,292 330,314 346,330 330,346 314,330 292,352 278,338 292,324 172,204"
            fill="#F8FAFC"
          />
          <polygon
            points="340,172 308,172 188,292 174,278 160,292 182,314 166,330 182,346 198,330 220,352 234,338 220,324 340,204"
            fill="#F8FAFC"
          />
        </g>
      </HexBase>
    </svg>
  );
}

export function SLobbyIcon({ size = 24, className = '', title = 'S-Lobby' }) {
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
      <HexBase clipId={`s-lobby-${uid}`}>
        <polygon
          points="228,168 352,168 352,244 316,244 316,274 282,244 228,244"
          fill="#111317"
          stroke="#F8FAFC"
          strokeWidth="12"
          strokeLinejoin="miter"
        />
        <polygon
          points="160,250 284,250 284,326 230,326 196,356 196,326 160,326"
          fill="#D91E2A"
          stroke="#111317"
          strokeWidth="12"
          strokeLinejoin="miter"
        />
      </HexBase>
    </svg>
  );
}

export function SBangIcon({ size = 24, className = '', title = 'S-BANG!' }) {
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
      <HexBase clipId={`s-bang-${uid}`}>
        <g stroke="#111317" strokeWidth="10" strokeLinejoin="miter">
          <polygon
            points="256,162 280,214 337,209 304,256 337,303 280,298 256,350 232,298 175,303 208,256 175,209 232,214"
            fill="#F8FAFC"
          />
          <circle cx="256" cy="158" r="14" fill="#F8FAFC" />
          <circle cx="341" cy="207" r="14" fill="#F8FAFC" />
          <circle cx="341" cy="305" r="14" fill="#F8FAFC" />
          <circle cx="256" cy="354" r="14" fill="#F8FAFC" />
          <circle cx="171" cy="305" r="14" fill="#F8FAFC" />
          <circle cx="171" cy="207" r="14" fill="#F8FAFC" />
          <circle cx="256" cy="256" r="24" fill="#D91E2A" />
        </g>
      </HexBase>
    </svg>
  );
}

export function SWerewolfIcon({ size = 24, className = '', title = 'S-Werewolf' }) {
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
      <HexBase clipId={`s-werewolf-${uid}`}>
        <path
          d="M 150 384 L 194 318 L 162 310 L 204 260 L 178 214 L 222 222 L 246 196 L 324 148 L 336 178 L 312 204 L 346 218 L 318 242 L 296 292 L 314 344 L 278 332 L 266 382 L 236 340 L 210 386 L 196 348 Z"
          fill="#111317"
          stroke="#F8FAFC"
          strokeWidth="10"
          strokeLinejoin="miter"
        />
        <polygon points="190,224 218,228 206,242" fill="#D91E2A" />
        <polygon points="214,344 248,290 278,264 260,330 238,314 228,354" fill="#D91E2A" />
        <polygon points="256,214 278,204 272,220" fill="#F8FAFC" />
      </HexBase>
    </svg>
  );
}

export function SSketchIcon({ size = 24, className = '', title = 'S-Sketch' }) {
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
      <HexBase clipId={`s-sketch-${uid}`}>
        <g transform="translate(256, 256) rotate(45)">
          <polygon
            points="-28,-128 28,-128 28,68 0,132 -28,68"
            fill="#111317"
            stroke="#111317"
            strokeWidth="18"
            strokeLinejoin="miter"
          />
          <rect x="-24" y="-124" width="48" height="32" fill="#F8FAFC" />
          <rect x="-24" y="-82" width="16" height="146" fill="#F8FAFC" />
          <rect x="-4" y="-82" width="12" height="146" fill="#111317" />
          <rect x="12" y="-82" width="12" height="146" fill="#D91E2A" />
          <polygon points="-24,72 24,72 0,126" fill="#F8FAFC" />
          <polygon points="-9,106 9,106 0,126" fill="#111317" />
        </g>
      </HexBase>
    </svg>
  );
}
