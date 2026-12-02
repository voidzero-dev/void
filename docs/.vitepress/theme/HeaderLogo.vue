<script setup lang="ts">
import { ref } from 'vue';

// The theme's header logo is a static <img>, so this inline copy replaces it to animate the dot.
const playing = ref(false);
const spotlight = ref<SVGRadialGradientElement>();

function moveLight(event: PointerEvent) {
  if (event.pointerType === 'touch' || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return;
  }
  const matrix = (event.currentTarget as SVGSVGElement).getScreenCTM();
  if (matrix && spotlight.value) {
    const { x, y } = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    spotlight.value.setAttribute('gradientTransform', `translate(${x} ${y})`);
  }
}

function play() {
  if (
    playing.value ||
    !matchMedia('(hover: hover) and (pointer: fine)').matches ||
    matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return;
  }
  playing.value = true;
}
</script>

<template>
  <svg
    class="void-header-logo text-[#08060d] dark:text-white"
    :class="{ 'is-playing': playing }"
    viewBox="0 0 72.24 15"
    fill="none"
    role="img"
    aria-label="Void"
    @mouseenter="play"
    @pointerenter="moveLight"
    @pointermove="moveLight"
  >
    <use href="#void-header-foil-letters" fill="currentColor" />
    <use
      fill="url(#void-header-foil-spectrum)"
      class="void-logo-foil"
      href="#void-header-foil-letters"
      mask="url(#void-header-foil-mask)"
      aria-hidden="true"
    />
    <g
      class="void-logo-dot"
      @animationend.self="playing = false"
      @animationcancel.self="playing = false"
    >
      <circle cx="69.123" cy="11.644" r="3.108" fill="#CB00E8" />
      <mask
        id="void-header-logo-mask"
        x="66.015"
        y="8.536"
        width="6.215"
        height="6.215"
        maskUnits="userSpaceOnUse"
        style="mask-type: alpha"
      >
        <circle cx="69.123" cy="11.644" r="3.108" fill="black" />
      </mask>
      <g mask="url(#void-header-logo-mask)">
        <g filter="url(#void-header-logo-blur)">
          <g class="void-logo-spin">
            <g id="void-header-logo-surface">
              <ellipse
                cx="66.513"
                cy="11.395"
                rx="0.994"
                ry="3.729"
                fill="#8400C4"
                transform="rotate(35 66.513 11.395)"
              />
              <ellipse
                cx="67.631"
                cy="8.66"
                rx="0.622"
                ry="2.113"
                fill="#8400C4"
                transform="rotate(35 67.631 8.66)"
              />
              <ellipse
                cx="71.982"
                cy="12.762"
                rx="0.87"
                ry="2.983"
                fill="#FF6E5C"
                transform="rotate(35 71.982 12.762)"
              />
              <ellipse
                cx="70.117"
                cy="14.876"
                rx="0.622"
                ry="1.865"
                fill="#FF6E5C"
                transform="rotate(35 70.117 14.876)"
              />
            </g>
            <!-- The next two turns of the surface, which roll in from the left as the dot spins. -->
            <use href="#void-header-logo-surface" x="-12.432" />
            <use href="#void-header-logo-surface" x="-24.864" />
            <!-- Planet-like bands that fade in while the dot spins. Each tile repeats every turn. -->
            <g class="void-logo-bands">
              <g id="void-header-logo-band-tile">
                <rect
                  x="64"
                  y="8.8"
                  width="5.6"
                  height="0.8"
                  fill="url(#void-header-logo-band-light)"
                />
                <rect
                  x="66.6"
                  y="9.8"
                  width="7.6"
                  height="1.1"
                  fill="url(#void-header-logo-band-coral)"
                />
                <rect
                  x="63.4"
                  y="11.1"
                  width="6"
                  height="0.9"
                  fill="url(#void-header-logo-band-purple)"
                />
                <rect
                  x="70.4"
                  y="11.2"
                  width="4.6"
                  height="0.8"
                  fill="url(#void-header-logo-band-light)"
                />
                <rect
                  x="64.6"
                  y="12.4"
                  width="8"
                  height="1.1"
                  fill="url(#void-header-logo-band-coral)"
                />
                <rect
                  x="67.2"
                  y="13.7"
                  width="7.2"
                  height="1"
                  fill="url(#void-header-logo-band-purple)"
                />
                <!-- These two run past the tile's right edge, where the next copy carries them on. -->
                <rect
                  x="71.6"
                  y="10.7"
                  width="6"
                  height="1"
                  fill="url(#void-header-logo-band-coral)"
                />
                <rect
                  x="72.4"
                  y="12.9"
                  width="5.2"
                  height="0.9"
                  fill="url(#void-header-logo-band-purple)"
                />
              </g>
              <use href="#void-header-logo-band-tile" x="-12.432" />
              <use href="#void-header-logo-band-tile" x="-24.864" />
            </g>
          </g>
        </g>
        <g filter="url(#void-header-logo-highlight)" opacity=".55">
          <ellipse
            cx="70.615"
            cy="9.779"
            rx="0.435"
            ry="1.616"
            fill="#FFE4DC"
            transform="rotate(35 70.615 9.779)"
          />
        </g>
      </g>
    </g>
    <defs>
      <path
        id="void-header-foil-letters"
        d="M5.366 0.249L9.199 10.691L12.97 0.249H18.128L12.41 14.751H5.78L0.062 0.249H5.366ZM27.592 15C21.48 15 18.29 12.431 18.29 7.5C18.29 2.569 21.48 0 27.592 0C33.704 0 36.915 2.569 36.915 7.5C36.915 12.431 33.704 15 27.592 15ZM27.592 11.416C30.472 11.416 31.819 10.193 31.819 7.5C31.819 4.786 30.472 3.564 27.592 3.564C24.712 3.564 23.365 4.786 23.365 7.5C23.365 10.193 24.712 11.416 27.592 11.416ZM39.433 14.751V0.249H44.406V14.751H39.433ZM47.83 14.751V0.249H56.946C61.98 0.249 64.86 2.548 64.86 7.5C64.86 12.472 61.96 14.751 56.925 14.751H47.83ZM59.764 7.5C59.764 4.786 58.603 3.771 56.241 3.771H52.802V11.229H56.241C58.603 11.229 59.764 10.214 59.764 7.5Z"
      />
      <linearGradient id="void-header-foil-spectrum" x2="1" y2=".45">
        <stop stop-color="#8b9dff" />
        <stop offset=".22" stop-color="#9bdfff" />
        <stop offset=".43" stop-color="#fff1ba" />
        <stop offset=".64" stop-color="#f4abdc" />
        <stop offset=".85" stop-color="#bda7ff" />
        <stop offset="1" stop-color="#8b9dff" />
      </linearGradient>
      <radialGradient
        id="void-header-foil-light"
        ref="spotlight"
        gradientUnits="userSpaceOnUse"
        cx="0"
        cy="0"
        r="22"
        gradientTransform="translate(32 7.5)"
      >
        <stop offset=".15" stop-color="white" />
        <stop offset="1" stop-color="white" stop-opacity="0" />
      </radialGradient>
      <mask
        id="void-header-foil-mask"
        maskUnits="userSpaceOnUse"
        x="0"
        y="0"
        width="66"
        height="15"
      >
        <rect width="66" height="15" fill="url(#void-header-foil-light)" />
      </mask>
      <filter
        id="void-header-logo-blur"
        x="62.286"
        y="4.807"
        width="13.674"
        height="13.674"
        color-interpolation-filters="sRGB"
        filterUnits="userSpaceOnUse"
      >
        <feGaussianBlur stdDeviation="0.497" />
      </filter>
      <filter
        id="void-header-logo-highlight"
        x="62.286"
        y="4.807"
        width="13.674"
        height="13.674"
        color-interpolation-filters="sRGB"
        filterUnits="userSpaceOnUse"
      >
        <feGaussianBlur stdDeviation="0.435" />
      </filter>
      <linearGradient id="void-header-logo-band-coral">
        <stop offset="0" stop-color="#FF6E5C" stop-opacity="0" />
        <stop offset=".5" stop-color="#FF6E5C" />
        <stop offset="1" stop-color="#FF6E5C" stop-opacity="0" />
      </linearGradient>
      <linearGradient id="void-header-logo-band-purple">
        <stop offset="0" stop-color="#8400C4" stop-opacity="0" />
        <stop offset=".5" stop-color="#8400C4" />
        <stop offset="1" stop-color="#8400C4" stop-opacity="0" />
      </linearGradient>
      <linearGradient id="void-header-logo-band-light">
        <stop offset="0" stop-color="#FFE4DC" stop-opacity="0" />
        <stop offset=".5" stop-color="#FFE4DC" stop-opacity=".6" />
        <stop offset="1" stop-color="#FFE4DC" stop-opacity="0" />
      </linearGradient>
    </defs>
  </svg>
</template>

<style scoped>
.void-header-logo {
  display: block;
  height: 1rem;
  width: calc(1rem * 72.24 / 15);
  overflow: visible;
}

.void-logo-foil {
  pointer-events: none;
  opacity: 0;
  transition: opacity 140ms ease-out;
}

@media (hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference) {
  .void-header-logo:hover .void-logo-foil {
    opacity: 0.8;
  }
}

a:focus-visible .void-logo-foil {
  opacity: 0.8;
}

@media (prefers-reduced-motion: reduce) {
  .void-logo-foil {
    transition: none;
  }
}

/* Grow from the baseline, keeping the dot's left edge, until it matches the letter height. */
.void-logo-dot {
  transform-box: view-box;
  transform-origin: 66.015px 14.752px;
}

.is-playing .void-logo-dot {
  animation: void-logo-grow 3.5s both;
}

/* Spin like a globe: the colour blobs roll left to right under the fixed highlight. */
.is-playing .void-logo-spin {
  animation: void-logo-spin 3.5s cubic-bezier(0.45, 0, 0.55, 1) both;
}

.void-logo-bands {
  opacity: 0;
}

.is-playing .void-logo-bands {
  animation: void-logo-bands 3.5s ease-in-out both;
}

@keyframes void-logo-grow {
  0% {
    transform: scale(1);
    animation-timing-function: cubic-bezier(0.45, 0, 0.2, 1);
  }
  20%,
  77% {
    transform: scale(2.333);
    animation-timing-function: cubic-bezier(0.6, 0, 0.4, 1);
  }
  100% {
    transform: scale(1);
  }
}

/* Two turns move the surface by twice the spacing of its copies, so the dot ends as it started. */
@keyframes void-logo-spin {
  to {
    transform: translateX(24.864px);
  }
}

/* Show the bands while the dot is full size, so the resting logo is unchanged. */
@keyframes void-logo-bands {
  0%,
  10% {
    opacity: 0;
  }
  30%,
  70% {
    opacity: 1;
  }
  88%,
  100% {
    opacity: 0;
  }
}
</style>

<style>
/* Hide the theme's static logo images that follow this component in the header link. */
.void-header-logo ~ img {
  display: none !important;
}
</style>
