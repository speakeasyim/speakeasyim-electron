export function renderPeerMuteButton(button, isMuted) {
    const action = isMuted ? 'Unmute' : 'Mute';
    const label = `${action} ${button.dataset.peerDisplayName} for me`;
    button.setAttribute('aria-label', label);
    button.title = `${label}. Right-click for volume.`;
    button.dataset.isMuted = String(isMuted);
    const icon = isMuted ? 'speaker-muted' : 'speaker';
    button.innerHTML = `<svg class="pixel-icon" viewBox="0 0 12 12" aria-hidden="true"><use href="#icon-${icon}"/></svg>`;
}
