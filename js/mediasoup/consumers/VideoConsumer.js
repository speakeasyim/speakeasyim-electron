import { registerMediaSinkTarget } from '../../audio/MediaSinkRouter.js';
import { ConsumerManager } from './ConsumerManager.js';
import { mediaResult, runMediaCommand } from '../voiceOwnerResults.js';

export class VideoConsumer extends ConsumerManager {
    constructor(dependencies) {
        super(dependencies);
        if (typeof dependencies.createRemoteStreamElement !== 'function') throw new TypeError('VideoConsumer requires element factory');
        this.createRemoteStreamElement = dependencies.createRemoteStreamElement;
        this._videoElements = new Map();
        this._videoElementOwnerConsumerIds = new Map();
        this._webcamPresentations = new Map();
    }

    handleNewVideoConsumer(data) {
        if (data.appData.share) return Promise.resolve(mediaResult('refused', 'screen-video-owned-by-watch'));
        return this.createConsumerWithScalability(data);
    }

    async _setupConsumer(consumer, data, scope) {
        const previousId = this._videoElementOwnerConsumerIds.get(consumer.producerId);
        if (previousId) this.closeConsumer(previousId);
        const owner = scope.child('webcam-presentation');
        const presentation = { owner, element: null, stream: new MediaStream([consumer.track]), placement: null, handoff: Promise.resolve() };
        const acquired = this.createRemoteStreamElement(`${consumer.appData.displayName}'s Webcam`, consumer.producerId);
        const placement = this._openWebcamPlacement(presentation);
        placement.scope.bindMedia({ resource: acquired, logger: this.logger, report: this.reportOwnerFailure });
        const element = owner.scope.adopt('webcam-presentation', acquired, resource => {
            const current = this._videoElements.get(consumer.producerId) === resource
                && this._videoElementOwnerConsumerIds.get(consumer.producerId) === consumer.id;
            if (current || resource.srcObject === presentation.stream) {
                resource.pause();
                resource.srcObject = null;
                resource.closest('.remote-item')?.remove();
            }
            if (current) {
                this._videoElements.delete(consumer.producerId);
                this._videoElementOwnerConsumerIds.delete(consumer.producerId);
                this._webcamPresentations.delete(consumer.producerId);
            }
        });
        presentation.element = element;
        owner.scope.commit('webcam-presentation-publication', () => {
            element.srcObject = presentation.stream;
            element.muted = true;
            registerMediaSinkTarget(element, placement.scope);
            this._videoElements.set(consumer.producerId, element);
            this._videoElementOwnerConsumerIds.set(consumer.producerId, consumer.id);
            this._webcamPresentations.set(consumer.producerId, presentation);
        });
        presentation.placement = Object.freeze({ owner: placement,
            played: placement.scope.waitMedia({ site: 'webcam-play', operation: 'play', resource: element, start: () => element.play() }) });
        for (let current = presentation.placement; ; current = presentation.placement) {
            try { await current.played; break; }
            catch (error) {
                if (owner.scope.isCancellation(error)) return mediaResult('cancelled', 'owner-retired');
                if (presentation.placement === current || !current.owner.scope.isCancellation(error)) throw error;
            }
        }
        owner.scope.commit('webcam-presentation-ready', () => this.emit('videoStreamSetup', { consumer, videoElement: element, stream: element.srcObject }));
    }

    _openWebcamPlacement(presentation) {
        return presentation.owner.scope.child('webcam-placement', { stop: () => {
            if (presentation.element?.srcObject === presentation.stream) { presentation.element.pause(); presentation.element.srcObject = null; }
        } });
    }

    reattachWebcamPresentation(producerId) {
        const presentation = this._webcamPresentations.get(producerId);
        if (!presentation || presentation.owner.scope.retired) return Promise.resolve(mediaResult('target-gone', 'webcam-presentation-absent'));
        const retired = presentation.placement.owner.retire('webcam-reparented').then(outcome => {
            for (const failure of [...outcome.disposerFailures, ...outcome.bodyFailures]) this.reportOwnerFailure(failure);
        });
        const handoff = Promise.all([presentation.handoff, retired]);
        presentation.handoff = handoff;
        const placement = this._openWebcamPlacement(presentation);
        const { element } = presentation;
        const played = placement.scope.run('webcam-placement', async scope => {
            await scope.wait('webcam-placement-handoff', () => handoff);
            scope.bindMedia({ resource: element, logger: this.logger, report: this.reportOwnerFailure });
            scope.commit('webcam-placement-publication', () => {
                element.srcObject = presentation.stream;
                registerMediaSinkTarget(element, scope);
            });
            await scope.waitMedia({ site: 'webcam-play', operation: 'play', resource: element, start: () => element.play() });
        });
        presentation.placement = Object.freeze({ owner: placement, played });
        return runMediaCommand(presentation.owner.scope, 'webcam-reattach', async scope => {
            try { await scope.run('webcam-placement-result', () => played); return mediaResult('applied'); }
            catch (error) {
                if (placement.scope.isCancellation(error) && !presentation.owner.scope.isCancellation(error)) return mediaResult('cancelled', 'webcam-placement-replaced');
                throw error;
            }
        }, this.reportOwnerFailure);
    }

    stopMedia() {
        const failures = [];
        for (const element of this._videoElements.values()) {
            try { element.pause(); element.srcObject = null; } catch (error) { failures.push(error); }
        }
        try { super.stopMedia(); } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, 'Video consumer stop failed');
    }

    getVideoElement(id) { return this._videoElements.get(id); }
    removeVideoElement(id, { expectedElement = this._videoElements.get(id) } = {}) {
        if (this._videoElements.get(id) !== expectedElement) return Promise.resolve(mediaResult('target-gone', 'webcam-presentation-replaced'));
        const consumerId = this._videoElementOwnerConsumerIds.get(id);
        return consumerId ? this.closeConsumer(consumerId) : Promise.resolve(mediaResult('already-retired', 'webcam-presentation-absent'));
    }
    handleProducerClosed(id) { return this.removeVideoElement(id); }
    closeWebcamConsumerByProducerId(id) { return this.removeVideoElement(id); }
    getDebugInfo() { return { ...super.getDebugInfo(), videoElementCount: this._videoElements.size }; }
}
