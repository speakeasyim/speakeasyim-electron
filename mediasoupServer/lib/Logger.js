import debug from 'debug';

const APP_NAME = 'speakeasy-server';
const namespaceLoggerCache = new Map();


const DEBUG_LOG_SINK = console.info.bind(console);
const INFO_LOG_SINK = console.info.bind(console);
const WARN_LOG_SINK = console.warn.bind(console);
const ERROR_LOG_SINK = console.error.bind(console);


function getLoggerNamespace(prefix, level) {
	if (!prefix)
	{
		return level ? `${APP_NAME}:${level}` : APP_NAME;
	}

	return level ? `${APP_NAME}:${level}:${prefix}` : `${APP_NAME}:${prefix}`;
}

function getOrCreateLogger(namespace, sink)
{
	let logger = namespaceLoggerCache.get(namespace);

	if (!logger)
	{
		logger = debug(namespace);
		logger.log = sink;
		namespaceLoggerCache.set(namespace, logger);
	}

	return logger;
}

class Logger
{
	constructor(prefix)
	{
		this._prefix = prefix || null;
		this._debug = null;
		this._info = null;
		this._warn = null;
		this._error = null;
	}

	get debug()
	{
		if (!this._debug)
		{
			this._debug = getOrCreateLogger(
				getLoggerNamespace(this._prefix),
				DEBUG_LOG_SINK
			);
		}

		return this._debug;
	}

	get info()
	{
		if (!this._info)
		{
			this._info = getOrCreateLogger(
				getLoggerNamespace(this._prefix, 'INFO'),
				INFO_LOG_SINK
			);
		}

		return this._info;
	}

	get warn()
	{
		if (!this._warn)
		{
			this._warn = getOrCreateLogger(
				getLoggerNamespace(this._prefix, 'WARN'),
				WARN_LOG_SINK
			);
		}

		return this._warn;
	}

	get error()
	{
		if (!this._error)
		{
			this._error = getOrCreateLogger(
				getLoggerNamespace(this._prefix, 'ERROR'),
				ERROR_LOG_SINK
			);
			// Write errors regardless of the DEBUG namespace filter.
			this._error.enabled = true;
		}

		return this._error;
	}
}

export default Logger;
