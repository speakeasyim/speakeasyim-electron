function resolveStreamKey(element) {
    if (element.dataset.streamKey) {
        return element.dataset.streamKey;
    }
    if (element.dataset.producerId) {
        return element.dataset.producerId;
    }
    return null;
}

export class DragDropManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('DragDropManager requires a dependencies object');
        }
        const requiredFunctions = [
            'registerDraggableHandlers',
            'getViewportSize',
            'createCustomEvent',
            'dispatchGlobalEvent'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`DragDropManager requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.registerDraggableHandlers = dependencies.registerDraggableHandlers;
        this.getViewportSize = dependencies.getViewportSize;
        this.createCustomEvent = dependencies.createCustomEvent;
        this.dispatchGlobalEvent = dependencies.dispatchGlobalEvent;

        // Configuration
        this.resizeHandleSize = 12; // Pixel area for resize handles (wider for easier grabs)
        this.minVisibleMargin = 50; // Minimum pixels that must remain visible on screen
        this.boundElements = new WeakMap(); // Track listeners per element for teardown support
        this.ownedElements = new Set();
        this.highestZIndexByDocument = new WeakMap();

        this.registerOwnerHandlers();
    }

    registerOwnerHandlers() {
        this.registerDraggableHandlers(
            (element) => this.makeDraggableAndResizable(element),
            (element) => this.teardownDraggable(element)
        );
    }

    _setLayoutStyle(element, property, value) {
        if (!element) {
            return;
        }

        element.style.setProperty(property, value, 'important');
    }

    makeDraggableAndResizable(element) {
        if (!element) {
            this.logger?.client.warn('[DragDropManager] Cannot make null element draggable');
            return;
        }

        // Remove any existing listeners so we can re-bind with the current ownerDocument
        this.teardownDraggable(element);

        let isResizing = false;
        let isDragging = false;
        let resizeDirection = '';
        let startX, startY, startWidth, startHeight, startLeft, startTop;
        const doc = element.ownerDocument || document;

        const onMouseMove = (e) => {
            if (isDragging) {
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                let newLeft = startLeft + dx;
                let newTop = startTop + dy;

                // Get container bounds (use parent element or viewport)
                const container = element.parentElement;
                const containerRect = container ? container.getBoundingClientRect() : null;
                const elementWidth = element.offsetWidth;
                const elementHeight = element.offsetHeight;

                // Calculate bounds - fully contain element within viewable area
                const minLeft = 0;
                const minTop = 0;
                const maxLeft = containerRect
                    ? containerRect.width - elementWidth
                    : (this.getViewportSize(doc)?.width || 0) - elementWidth;
                const maxTop = containerRect
                    ? containerRect.height - elementHeight
                    : (this.getViewportSize(doc)?.height || 0) - elementHeight;

                // Clamp position within bounds
                newLeft = Math.max(minLeft, Math.min(newLeft, maxLeft));
                newTop = Math.max(minTop, Math.min(newTop, maxTop));

                this._setLayoutStyle(element, 'left', `${newLeft}px`);
                this._setLayoutStyle(element, 'top', `${newTop}px`);
            } else if (isResizing) {
                this.handleResize(e, {
                    startX, startY, startWidth, startHeight, startLeft, startTop,
                    resizeDirection, element, doc
                });
            }
        };

        const onMouseUp = () => {
            isResizing = false;
            isDragging = false;
            element.style.cursor = 'move';
            doc.documentElement.removeEventListener('mousemove', onMouseMove);
            doc.documentElement.removeEventListener('mouseup', onMouseUp);
        };

        // Mouse move for cursor changes
        const onMouseMoveOver = (e) => {
            if (isResizing || isDragging) return;

            const rect = element.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) return;

            resizeDirection = this.getResizeDirection(e, rect);
            element.style.cursor = this.getCursor(resizeDirection);
        };
        element.addEventListener('mousemove', onMouseMoveOver);

        // Mouse down to start drag/resize
        const onMouseDown = (e) => {
            // Don't interfere with buttons or explicit close buttons
            if (e.target.tagName === 'BUTTON' || e.target.closest('.close-button')) {
                return;
            }

            e.preventDefault();

            startX = e.clientX;
            startY = e.clientY;
            startWidth = element.offsetWidth;
            startHeight = element.offsetHeight;
            startLeft = element.offsetLeft;
            startTop = element.offsetTop;

            const rect = element.getBoundingClientRect();
            const currentDirection = this.getResizeDirection(e, rect);
            if (currentDirection) {
                resizeDirection = currentDirection;
            }

            // If the mousedown originates on a VIDEO element, only proceed
            // when the pointer is within the resize handle region (near edges).
            // This preserves normal video control interactions while still
            // allowing resize when grabbing the edges/corners of the video.
            if (e.target.tagName === 'VIDEO' && !resizeDirection && !element.classList.contains('remote-item')) {
                return;
            }

            if (resizeDirection) {
                isResizing = true;
            } else {
                isDragging = true;
                element.style.cursor = 'grabbing';
            }

            try {
                const streamKey = resolveStreamKey(element);
                const event = this.createCustomEvent('remoteStreamLayoutManualOverride', {
                    detail: {
                        streamKey,
                        source: 'drag-drop'
                    }
                });
                this.dispatchGlobalEvent(event);
            } catch (_) {
                // Ignore optional manual-override signal failures.
            }

            // Bring element to front
            this._setLayoutStyle(element, 'position', 'absolute');
            this._setLayoutStyle(element, 'z-index', String(this._getNextZIndex(doc, element)));

            doc.documentElement.addEventListener('mousemove', onMouseMove);
            doc.documentElement.addEventListener('mouseup', onMouseUp);
        };
        element.addEventListener('mousedown', onMouseDown);

        this.boundElements.set(element, {
            doc,
            onMouseMove,
            onMouseUp,
            onMouseMoveOver,
            onMouseDown
        });
        this.ownedElements.add(element);

        if (this.logger) {
            this.logger.client.debug('[DragDropManager] Made element draggable and resizable');
        }
    }

    getResizeDirection(e, rect) {
        const onLeft = e.clientX >= rect.left && e.clientX <= rect.left + this.resizeHandleSize;
        const onRight = e.clientX <= rect.right && e.clientX >= rect.right - this.resizeHandleSize;
        const onTop = e.clientY >= rect.top && e.clientY <= rect.top + this.resizeHandleSize;
        const onBottom = e.clientY <= rect.bottom && e.clientY >= rect.bottom - this.resizeHandleSize;

        if (onTop && onLeft) return 'top-left';
        if (onTop && onRight) return 'top-right';
        if (onBottom && onLeft) return 'bottom-left';
        if (onBottom && onRight) return 'bottom-right';
        if (onTop) return 'top';
        if (onBottom) return 'bottom';
        if (onLeft) return 'left';
        if (onRight) return 'right';
        return '';
    }

    getCursor(resizeDirection) {
        switch (resizeDirection) {
            case 'top-left':
            case 'bottom-right':
                return 'nwse-resize';
            case 'top-right':
            case 'bottom-left':
                return 'nesw-resize';
            case 'top':
            case 'bottom':
                return 'ns-resize';
            case 'left':
            case 'right':
                return 'ew-resize';
            default:
                return 'move';
        }
    }

    handleResize(e, context) {
        const { startX, startY, startWidth, startHeight, startLeft, startTop, resizeDirection, element, doc } = context;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;

        let newWidth = startWidth;
        let newHeight = startHeight;
        let newLeft = startLeft;
        let newTop = startTop;

        // Calculate new dimensions based on resize direction
        if (resizeDirection.includes('right')) newWidth = startWidth + dx;
        if (resizeDirection.includes('left')) {
            newWidth = startWidth - dx;
            newLeft = startLeft + dx;
        }
        if (resizeDirection.includes('bottom')) newHeight = startHeight + dy;
        if (resizeDirection.includes('top')) {
            newHeight = startHeight - dy;
            newTop = startTop + dy;
        }

        // Get container bounds for constraint checking
        const container = element.parentElement;
        const containerRect = container ? container.getBoundingClientRect() : null;
        const maxWidth = containerRect
            ? containerRect.width
            : (this.getViewportSize(doc)?.width || 0);
        const maxHeight = containerRect
            ? containerRect.height
            : (this.getViewportSize(doc)?.height || 0);

        // Apply minimum size constraints
        const minSize = 50;

        // Constrain position to keep element accessible
        if (newTop < 0) {
            newHeight = newHeight + newTop; // Reduce height by amount above top
            newTop = 0;
        }
        if (newLeft < 0) {
            newLeft = 0;
        }

        // Constrain maximum dimensions to container
        if (newLeft + newWidth > maxWidth) {
            newWidth = maxWidth - newLeft;
        }
        if (newTop + newHeight > maxHeight) {
            newHeight = maxHeight - newTop;
        }

        // Apply size with minimum constraints
        if (newWidth > minSize) {
            this._setLayoutStyle(element, 'width', `${newWidth}px`);
            this._setLayoutStyle(element, 'left', `${newLeft}px`);
        }
        if (newHeight > minSize) {
            this._setLayoutStyle(element, 'height', `${newHeight}px`);
            this._setLayoutStyle(element, 'top', `${newTop}px`);
        }
    }

    _getNextZIndex(doc = document, element = null) {
        let highestZIndex = this.highestZIndexByDocument.get(doc);
        if (!Number.isFinite(highestZIndex)) {
            highestZIndex = this.getHighestZIndex(doc);
        }

        const elementZIndex = parseFloat(element?.style?.zIndex) || 0;
        const nextZIndex = Math.max(highestZIndex, elementZIndex) + 1;
        this.highestZIndexByDocument.set(doc, nextZIndex);
        return nextZIndex;
    }

    getHighestZIndex(doc = document) {
        return Math.max(
            0,
            ...Array.from(doc.querySelectorAll('.remote-item'))
                .map(el => parseFloat(el.style.zIndex) || 0)
        );
    }

    // Public methods

    teardownDraggable(element) {
        if (!element) return;
        const handlers = this.boundElements.get(element);
        if (!handlers) return;

        const { doc, onMouseMove, onMouseUp, onMouseMoveOver, onMouseDown } = handlers;
        element.removeEventListener('mousemove', onMouseMoveOver);
        element.removeEventListener('mousedown', onMouseDown);

        // Ensure no stray listeners remain on the owning document
        if (doc?.documentElement) {
            doc.documentElement.removeEventListener('mousemove', onMouseMove);
            doc.documentElement.removeEventListener('mouseup', onMouseUp);
        }

        this.boundElements.delete(element);
        this.ownedElements.delete(element);
    }

    destroy() {
        for (const element of [...this.ownedElements]) {
            this.teardownDraggable(element);
        }
    }
}

export default DragDropManager;
