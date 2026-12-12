// #!/usr/bin/env babel-node
// -*- coding: utf-8 -*-
/** @module reverse-proxy-middleware */
'use strict'
/* !
    region header
    [Project page](https://tsickert.com/reverse-proxy-middleware)

    Copyright Torben Sickert (info["~at~"]tsickert.com) 16.12.2012

    License
    -------

    This library written by Torben Sickert stands under a creative commons
    naming 4.0 international license.
    See https://creativecommons.org/licenses/by/4.0/deed.de
    endregion
*/
// region imports
import type {
    CompilationResult, Mapping, PlainObject, RecursivePartial
} from 'clientnode'

import type {
    APIPostEvaluationExpression,
    APIPreEvaluationExpression,
    APIPostEvaluationResult,
    APIPreEvaluationResult,
    BufferedHTTPServerRequest,
    BufferedSocket,
    Configuration,
    EvaluationParameters,
    EvaluationScopeStateAPI,
    EvaluationScopeStateAPIs,
    Forwarders,
    HeaderTransformation,
    HTTPServer,
    HTTPServerRequest,
    HTTPServerResponse,
    HTTPStream,
    OutgoingHTTPHeaders,
    ParsedContent,
    ResolvedAPIExpressions,
    ResolvedHeaderTransformation,
    ResolvedHeaderTransformations,
    ResolvedForwarder,
    ResolvedForwarders,
    ResolvedStateAPI,
    Server,
    Socket,
    StateAPI,
    StringReplacer
} from './type'

import {
    compile,
    copy,
    evaluateAsyncDynamicData,
    evaluateDynamicData,
    extend,
    isFile,
    Logger,
    MAXIMAL_NUMBER_OF_ITERATIONS,
    modifyObject,
    represent,
    timeout,
    UTILITY_SCOPE,
    UTILITY_SCOPE_NAMES,
    UTILITY_SCOPE_VALUES
} from 'clientnode'
import {readFile} from 'fs/promises'
import {createServer as createHTTP1Server, RequestListener} from 'http'
import {createServer as createHTTPSServer} from 'https'
import {createConnection as createPlainConnection, isIP} from 'net'
import {resolve as resolvePath} from 'path'
import {connect as createSecureConnection} from 'tls'

import packageConfiguration from '../package.json'
// endregion
export const EVALUATION_SCOPE_NAMES = [
    ...UTILITY_SCOPE_NAMES,
    'data',
    'error',
    'request',
    'response',
    'stateAPI',
    'stateAPIs'
] as const

export const log = new Logger({name: 'reverse-proxy-middleware'})
/*
    NOTE: Headers controlling the persistence of a connection or addressing the
    proxy itself are never forwarded.
*/
export const HOP_BY_HOP_CONNECTION_HEADERS = new RegExp(
    '\\r?\\n(' +
    [
        'connection',
        'keep-alive',
        'proxy-authorization',
        'proxy-connection',
        'te',
        'trailer'
    ].join('|') +
    '):[^\\r\\n]*',
    'gi'
)
// NOTE: Backend response headers have to be complete within this limit.
export const MAXIMAL_RESPONSE_HEADER_SIZE = 64 * 1024

/**
 * Error indicating a request body exceeding the configured maximal size.
 */
export class RequestTooLargeError extends Error {
    /**
     * Initializes the error with a describing message.
     * @param maximalSize - Exceeded maximal size in bytes.
     */
    constructor(maximalSize: number) {
        super(
            'Request body exceeds the maximal size of ' +
            `${String(maximalSize)} bytes.`
        )
        this.name = 'RequestTooLargeError'
    }
}
/**
 * Determines the end of the http header in given raw message.
 * @param data - Raw http message (start).
 * @returns Index after the blank line terminating the header or "-1" if the
 * header is not complete yet.
 */
export const getHeaderEndIndex = (data: Buffer): number => {
    const indexes: Array<number> = []
    for (const delimiter of ['\r\n\r\n', '\n\n']) {
        const index: number = data.indexOf(delimiter)
        if (index !== -1)
            indexes.push(index + delimiter.length)
    }

    return indexes.length ? Math.min(...indexes) : -1
}

// region forwarder
/**
 * Runs all state apis of given forwarder: evaluates their pre expressions,
 * requests used state apis and evaluates their post expressions. Ends the
 * response when an expression returns a status code.
 * @param request - Buffered incoming request.
 * @param response - Response to the client.
 * @param forwarder - Forwarder whose state apis should be applied.
 * @returns Promise resolving to an object indicating whether the request
 * should be forwarded and holding the resulting state api scope.
 */
export const applyStateAPIs = async (
    request: BufferedHTTPServerRequest,
    response: HTTPServerResponse,
    forwarder: ResolvedForwarder
): Promise<{result: boolean, scope: EvaluationScopeStateAPIs}> => {
    const stateAPIScope: EvaluationScopeStateAPIs = {}
    /**
     * Answers the client with an internal server error. Failing expressions
     * never let a request pass, since they may guard it.
     * @param description - Description of the failed expression.
     * @param error - Thrown error.
     * @returns Result indicating to not forward the request.
     */
    const fail = (
        description: string, error: unknown
    ): {result: false, scope: EvaluationScopeStateAPIs} => {
        void log.error(
            `Failed running ${description}: answer with status code 500.`,
            error
        )

        response.statusCode = 500
        response.end()

        return {result: false, scope: stateAPIScope}
    }

    let state: EvaluationScopeStateAPI
    for (const stateAPI of forwarder.stateAPIs) {
        state =
            stateAPIScope[stateAPI.name] =
            {
                configuration: stateAPI,
                error: null,
                response: null
            }
        let useStateAPI = false

        let index = 1
        for (const expression of stateAPI.expressions.pre) {
            let result: APIPreEvaluationResult
            try {
                result = expression(
                    ...UTILITY_SCOPE_VALUES,
                    stateAPI.data,
                    null,
                    request,
                    response,
                    state,
                    stateAPIScope
                )
            } catch (error) {
                return fail(
                    `${String(index)}. pre expression of state api ` +
                    `"${stateAPI.name}"`,
                    error
                )
            }

            if (typeof result === 'number') {
                void log.info(
                    'Break request caused by state api',
                    `"${stateAPI.name}" with status code ${String(result)}.`
                )

                response.statusCode = result
                response.end()

                return {result: false, scope: stateAPIScope}
            }

            if (result === 'break')
                break

            index += 1

            if (typeof result === 'boolean')
                if (result)
                    useStateAPI = true
                else
                    break
        }

        if (useStateAPI) {
            void log.info(`Use state api: "${stateAPI.name}"`)

            let error: Error | null = null

            /*
                NOTE: The determined url belongs to this request only, so the
                shared configuration is never mutated.
            */
            let url: string | undefined = stateAPI.url
            if (stateAPI.urlExpression)
                try {
                    url = stateAPI.urlExpression(
                        ...UTILITY_SCOPE_VALUES,
                        stateAPI.data,
                        null,
                        request,
                        response,
                        state,
                        stateAPIScope
                    )
                } catch (error) {
                    return fail(
                        `url expression of state api "${stateAPI.name}"`,
                        error
                    )
                }
            state.configuration = {...stateAPI, url}

            void log.debug(
                '\nState api configuration is:',
                represent(state.configuration)
            )

            try {
                state.response = await fetch(
                    url as string, stateAPI.options
                ) as Response & {data: Mapping<unknown>}
            } catch (givenError) {
                error = givenError as Error

                void log.warn(
                    `Running state api request for "${stateAPI.name}" throws`,
                    'error:',
                    error
                )
            }

            if (
                state.response &&
                state.response.headers.has('content-type') &&
                /application\/json(;.*)?$/.test(
                    state.response.headers.get('content-type') as string
                )
            )
                try {
                    state.response.data =
                        await state.response.json() as PlainObject
                } catch (givenError) {
                    error = givenError as Error

                    void log.warn(
                        'Parsing state api json response for',
                        `"${stateAPI.name}" throws error:`,
                        error
                    )
                }

            void log.debug(
                `\nState api response is:`, represent(state.response)
            )

            index = 1
            for (const expression of stateAPI.expressions.post) {
                let result: APIPostEvaluationResult
                try {
                    result = expression(
                        ...UTILITY_SCOPE_VALUES,
                        stateAPI.data,
                        error,
                        request,
                        response,
                        state,
                        stateAPIScope
                    )
                } catch (error) {
                    return fail(
                        `${String(index)}. post expression of state api ` +
                        `"${stateAPI.name}"`,
                        error
                    )
                }

                if (typeof result === 'number') {
                    void log.info(
                        'Break request caused by state api',
                        `"${stateAPI.name}" with status code ` +
                        `${String(result)}.`
                    )

                    response.statusCode = result
                    response.end()

                    return {result: false, scope: stateAPIScope}
                }

                if (result === 'break')
                    break

                index += 1
            }
        }
    }

    return {result: true, scope: stateAPIScope}
}
/**
 * Determines the first forwarder (sorted by name) whose use expression matches
 * given request.
 * @param request - Buffered incoming request.
 * @param response - Response to the client.
 * @param forwarders - Forwarders to check.
 * @returns Determined forwarder or "null" if none matches.
 */
export const determineForwarder = (
    request: BufferedHTTPServerRequest,
    response: HTTPServerResponse,
    forwarders: ResolvedForwarders
): null | ResolvedForwarder => {
    for (const [name, forwarder] of Object.entries(forwarders)
        .sort(([firstName], [secondName]) =>
            firstName.localeCompare(secondName)
        )
    ) {
        const state: EvaluationScopeStateAPI = {
            configuration: forwarder,
            error: null,
            response: null
        }

        if (forwarder.useExpression(
            ...UTILITY_SCOPE_VALUES,
            forwarder,
            null,
            request,
            response,
            state,
            {[name]: state}
        )) {
            void log.info(`Determined forwarder is: "${name}".`)

            return forwarder
        }
    }

    return null
}
/**
 * Merges each forwarder with the base forwarder and compiles its header
 * transformations, state api expressions and use expression into functions.
 * @param forwarders - Forwarder configurations including the base one.
 * @returns Mapping of resolved forwarders without the base one.
 */
export const resolveForwarders = (
    forwarders: Forwarders
): ResolvedForwarders => {
    const resolvedForwarders: ResolvedForwarders = {}
    for (const [name, givenForwarder] of Object.entries(forwarders))
        if (name !== 'base') {
            const forwarder = extend(
                true,
                {name},
                modifyObject(
                    copy(forwarders.base) as unknown as ResolvedForwarder,
                    givenForwarder as unknown as ResolvedForwarder
                ),
                givenForwarder as unknown as ResolvedForwarder
            ) as unknown as ResolvedForwarder
            // region normalize header transformations
            const headerTransformations: ResolvedHeaderTransformations = {
                retrieve: [],
                send: []
            }
            for (const type of ['retrieve', 'send'] as const)
                for (const givenTransformation of (
                    [] as Array<HeaderTransformation>
                ).concat(
                    forwarder.headerTransformations[type] as
                        unknown as
                        HeaderTransformation
                )) {
                    const transformation: ResolvedHeaderTransformation = {
                        ...givenTransformation,
                        sourceRun: () => '',
                        targetRun: () => ''
                    }

                    if (Object.prototype.hasOwnProperty.call(
                        transformation, 'source'
                    ))
                        if (transformation.source instanceof RegExp)
                            transformation.sourceRun = (): RegExp =>
                                transformation.source as RegExp
                        else if (typeof transformation.source === 'string') {
                            const result: CompilationResult<RegExp|string> =
                                compile<RegExp | string>(
                                    transformation.source,
                                    {scope: EVALUATION_SCOPE_NAMES as
                                        unknown as
                                        Array<string>
                                    }
                                )

                            if (result.error)
                                throw new Error(result.error)

                            transformation.sourceRun = result.templateFunction
                        } else if (transformation.source)
                            transformation.sourceRun = transformation.source

                    if (Object.prototype.hasOwnProperty.call(
                        transformation, 'target'
                    ))
                        if (typeof transformation.target === 'string') {
                            const result: CompilationResult<
                                string | StringReplacer
                            > = compile<string | StringReplacer>(
                                transformation.target,
                                {scope: EVALUATION_SCOPE_NAMES as
                                    unknown as
                                    Array<string>
                                }
                            )

                            if (result.error)
                                throw new Error(result.error)

                            transformation.targetRun = result.templateFunction
                        } else if (transformation.target)
                            transformation.targetRun = transformation.target

                    headerTransformations[type].push(transformation)
                }
            forwarder.headerTransformations = headerTransformations
            // endregion
            // region state apis
            const stateAPIs: Array<ResolvedStateAPI> = []
            const givenStateAPIs: Array<StateAPI> = ([] as Array<StateAPI>)
                .concat(
                    (forwarder as Partial<ResolvedForwarder>).stateAPIs || []
                )
            const baseAPI: StateAPI = givenStateAPIs.filter(
                (api: StateAPI): boolean => api.name === 'base'
            )[0]

            const extendedGivenStateAPIs: Array<StateAPI> = []
            for (const api of givenStateAPIs)
                if (api.name !== 'base')
                    extendedGivenStateAPIs.push(
                        extend(
                            true,
                            {},
                            modifyObject(copy(baseAPI), api),
                            api
                        )
                    )

            for (const api of extendedGivenStateAPIs) {
                // region normalize url expression
                if (typeof api.urlExpression === 'string') {
                    const result: CompilationResult =
                        compile(
                            api.urlExpression,
                            {scope: EVALUATION_SCOPE_NAMES as
                                unknown as
                                Array<string>
                            }
                        )

                    if (result.error)
                        throw new Error(result.error)

                    api.urlExpression = result.templateFunction
                }
                // endregion
                // region normalize pre / post expressions
                const expressions: ResolvedAPIExpressions = {pre: [], post: []}

                for (const expression of (
                    [] as Array<APIPreEvaluationExpression>
                ).concat(api.expressions?.pre || []))
                    if (typeof expression === 'string') {
                        const result: CompilationResult<
                            APIPreEvaluationResult
                        > = compile<APIPreEvaluationResult>(
                            expression,
                            {scope: EVALUATION_SCOPE_NAMES as
                                unknown as
                                Array<string>
                            }
                        )

                        if (result.error)
                            throw new Error(result.error)

                        expressions.pre.push(result.templateFunction)
                    } else
                        expressions.pre.push(expression)

                for (const expression of (
                    [] as Array<APIPostEvaluationExpression>
                ).concat(api.expressions?.post || []))
                    if (typeof expression === 'string') {
                        const result: CompilationResult<
                            APIPostEvaluationResult
                        > = compile<APIPostEvaluationResult>(
                            expression,
                            {scope: EVALUATION_SCOPE_NAMES as
                                unknown as
                                Array<string>
                            }
                        )

                        if (result.error)
                            throw new Error(result.error)

                        expressions.post.push(result.templateFunction)
                    } else
                        expressions.post.push(expression)

                ;(api as unknown as ResolvedStateAPI).expressions = expressions
                // endregion
                stateAPIs.push(api as unknown as ResolvedStateAPI)
            }

            forwarder.stateAPIs = stateAPIs
            // endregion
            // region normalize use expression
            if (typeof forwarder.useExpression === 'string') {
                const result: CompilationResult<boolean> = compile(
                    forwarder.useExpression,
                    {scope: EVALUATION_SCOPE_NAMES as
                        unknown as
                        Array<string>
                    }
                )

                if (result.error)
                    throw new Error(result.error)

                forwarder.useExpression = result.templateFunction
            }
            // endregion
            resolvedForwarders[name] = forwarder
        }

    return resolvedForwarders
}
// endregion
/**
 * Extracts the body of given buffered json request and stores the raw body
 * and its parsed content into the request's socket buffer.
 * @param bufferedRequest - Buffered request to enrich.
 */
export const addParsedContentToRequest = (
    bufferedRequest: BufferedHTTPServerRequest
): void => {
    if (
        bufferedRequest.headers['content-type'] &&
        /application\/json(;.*)?$/.test(
            bufferedRequest.headers['content-type']
        )
    )
        try {
            const data: Buffer =
                Buffer.concat(bufferedRequest.socket.buffer.data)
            // NOTE: The body starts after the first blank line.
            const headerEndIndex: number = getHeaderEndIndex(data)
            bufferedRequest.socket.buffer.body = headerEndIndex === -1 ?
                '' :
                data.subarray(headerEndIndex).toString()
            bufferedRequest.socket.buffer.content =
                JSON.parse(bufferedRequest.socket.buffer.body) as ParsedContent
        } catch {
            void log.warn('Error parsing given request.', bufferedRequest)
        }
}
/**
 * Applies given header transformations to given raw http message content by
 * adding, replacing or removing headers.
 * @param content - Raw http message content.
 * @param headerTransformations - Transformations to apply.
 * @param parameters - Evaluation parameters for the transformation functions.
 * @returns Transformed content.
 */
export const transformHeaders = (
    content: string,
    headerTransformations: Array<ResolvedHeaderTransformation>,
    parameters: EvaluationParameters
): string => {
    let newLinePrinted = false
    for (const transformation of headerTransformations)
        try {
            const source: null | RegExp | string | undefined =
                transformation.sourceRun(...parameters)
            const target: null | string | StringReplacer | undefined =
                transformation.targetRun(...parameters)

            if (
                [null, undefined].includes(source as null) ||
                typeof source === 'string' &&
                source.trim() === ''
            ) {
                if (
                    [null, undefined].includes(target as null) ||
                    typeof target === 'string' &&
                    target.trim() === ''
                )
                    continue

                // Add new header.
                content = content.replace(
                    /(\s*\n)\s*\n\s*/,
                    (
                        substring: string,
                        delimiter: string,
                        ...parameters: Array<unknown>
                    ): string => {
                        const result: string =
                            typeof target === 'string' ?
                                target :
                                target ?
                                    target(
                                        substring, delimiter, ...parameters
                                    ) :
                                    ''

                        return `${delimiter}${result}${substring}`
                    }
                )
            } else {
                if (!newLinePrinted) {
                    void log.debug()
                    newLinePrinted = true
                }
                // Search and replace (or remove) header.
                void log.debug(
                    `Search for "${source as string}" and replace with`,
                    `${represent(target)}.`
                )

                if (source)
                    content = content.replace(source, target as string)
            }
        } catch (error) {
            void log.warn(
                '\nCould not apply header transformation with source ' +
                (transformation.source ?
                    represent(transformation.source) :
                    '"add"'
                ) +
                ' and replacement ' +
                (transformation.target ?
                    represent(transformation.target) :
                    '"remove"'
                ) +
                ':',
                error
            )
        }

    return content
}
/**
 * Forwards given buffered request to the forwarder's backend and pipes the
 * (optionally header transformed) backend response back to the client.
 * @param request - Buffered incoming request.
 * @param response - Response to the client.
 * @param forwarder - Forwarder to use.
 * @param stateAPIScope - Results of the applied state apis.
 * @returns Promise resolving when the backend connection has been closed.
 */
export const reverseProxyBufferedRequest = async (
    request: BufferedHTTPServerRequest,
    response: HTTPServerResponse,
    forwarder: ResolvedForwarder,
    stateAPIScope: EvaluationScopeStateAPIs
): Promise<void> =>
    new Promise((resolve: () => void, reject: (error: Error) => void): void => {
        const clientSocket: Socket = response.socket
        const createConnection: typeof createSecureConnection = forwarder.tls ?
            createSecureConnection :
            createPlainConnection as unknown as typeof createSecureConnection
        const portSuffix: string = (
            forwarder.tls && forwarder.port !== 443 ||
            !forwarder.tls && forwarder.port !== 80
        ) ?
            `:${String(forwarder.port)}` :
            ''

        const serverSocket = createConnection(
            {
                host: forwarder.host,
                port: forwarder.port,
                ...(forwarder.tls ?
                    {
                        // NOTE: Server names have to be host names.
                        ...(isIP(forwarder.host) ?
                            {} :
                            {servername: forwarder.host}
                        ),
                        rejectUnauthorized: forwarder.rejectUnauthorized
                    } :
                    {}
                )
            },
            () => {
                void log.info(
                    `\nConnection to: http${forwarder.tls ? 's' : ''}://` +
                    `${forwarder.host}${portSuffix} established.`
                )
            }
        )
        serverSocket.on('error', (error: Error) => {
            void log.error('Proxy to server error', error)

            reject(error)
        })

        const parameters: EvaluationParameters = [
            ...UTILITY_SCOPE_VALUES,
            {clientSocket, serverSocket},
            null,
            request,
            response,
            null,
            stateAPIScope
        ]

        // Send data from server back to client.
        let pendingResponseHeader: Buffer | null = null
        if (forwarder.headerTransformations.retrieve.length) {
            /*
                NOTE: Only the header is transformed. It is collected until
                complete and the body is passed through untouched (and with
                backpressure), so binary bodies stay intact.
            */
            pendingResponseHeader = Buffer.alloc(0)
            /**
             * Collects the backend response header, transforms and sends it
             * when complete and pipes the remaining response afterwards.
             * @param buffer - Received chunk.
             */
            const onData = (buffer: Buffer): void => {
                const data: Buffer =
                    Buffer.concat([pendingResponseHeader as Buffer, buffer])
                const headerEndIndex: number = getHeaderEndIndex(data)

                if (headerEndIndex === -1) {
                    if (data.length > MAXIMAL_RESPONSE_HEADER_SIZE) {
                        pendingResponseHeader = null
                        serverSocket.destroy(new Error(
                            'Backend response header exceeds ' +
                            `${String(MAXIMAL_RESPONSE_HEADER_SIZE)} bytes.`
                        ))
                    } else
                        pendingResponseHeader = data

                    return
                }

                pendingResponseHeader = null
                serverSocket.pause()
                serverSocket.off('data', onData)

                // NOTE: Header bytes are represented one to one by "latin1".
                let content: string =
                    data.subarray(0, headerEndIndex).toString('latin1')

                void log.info(
                    `\n <=== Got response header from backend:\n\n${content}`
                )

                content = transformHeaders(
                    content,
                    forwarder.headerTransformations.retrieve,
                    parameters
                )

                void log.info(
                    `\n <<<< Send response header to client:\n\n${content}`
                )

                clientSocket.write(Buffer.from(content, 'latin1'))
                if (data.length > headerEndIndex)
                    clientSocket.write(data.subarray(headerEndIndex))

                serverSocket.pipe(clientSocket)

                resolve()
            }
            serverSocket.on('data', onData)
        } else
            serverSocket.pipe(clientSocket)

        /*
            NOTE: A closed client connection makes the backend connection
            obsolete. Without header transformations the request is finished
            when the backend connection has been closed.
        */
        /**
         * Destroys the backend connection.
         */
        const onClientClose = (): void => {
            serverSocket.destroy()
        }
        clientSocket.once('close', onClientClose)
        let connected = false
        serverSocket.on('close', (): void => {
            clientSocket.off('close', onClientClose)

            // NOTE: Forward an incomplete header as it is.
            if (pendingResponseHeader?.length)
                clientSocket.write(pendingResponseHeader)

            /*
                NOTE: Each client connection serves exactly one request (see
                "createServer"), so the client connection is finished when
                the backend has sent its response. Failed connections are
                answered by the request handler instead.
            */
            if (connected)
                clientSocket.end()

            resolve()
        })

        serverSocket.on('connect', () => {
            connected = true

            let headerProcessed = false
            for (const buffer of request.socket.buffer.data) {
                if (!headerProcessed) {
                    let content: string = buffer.toString()

                    void log.debug(
                        `\n ===> Got request header from client:\n\n${content}`
                    )

                    if (forwarder.tls)
                        /*
                            NOTE: TLS support was introduced in version 1.1.
                            Only the request line is changed.
                        */
                        content = content.replace(
                            /^([^\r\n]* )HTTP\/1\.0(\r?\n)/i, '$1HTTP/1.1$2'
                        )

                    /*
                        NOTE: The backend connection is used for this request
                        only, so the backend has to close it after responding.
                    */
                    const headerEndIndex: number = content.search(/\r?\n\r?\n/)
                    if (headerEndIndex !== -1)
                        content =
                            content.substring(0, headerEndIndex)
                                .replace(HOP_BY_HOP_CONNECTION_HEADERS, '') +
                            '\r\nConnection: close' +
                            content.substring(headerEndIndex)

                    /*
                        Overwrite proxy host with destination one: Each given
                        host header is replaced by exactly one.
                    */
                    if (/\nhost:/i.test(content))
                        content = content
                            .replace(/\r?\nhost:[^\r\n]*/gi, '')
                            .replace(
                                /^([^\r\n]*)(\r?\n)/,
                                `$1$2Host: ${forwarder.host}${portSuffix}$2`
                            )

                    content = transformHeaders(
                        content,
                        forwarder.headerTransformations.send,
                        parameters
                    )

                    void log.debug(
                        `\n >>>> Send request header to backend:\n\n${content}`
                    )

                    serverSocket.write(content)

                    headerProcessed = true
                    continue
                }

                serverSocket.write(buffer)
            }
        })
    })
// region server
/**
 * Loads the package configuration extended by "configuration.json" and
 * "secure-configuration.json" files found in given directory, evaluates all
 * dynamic values and loads configured key and certificate files into the node
 * server options.
 * @param directoryPath - Directory to search configuration files in.
 * @param baseConfiguration - Configuration to extend.
 * @returns A promise resolving to the evaluated configuration.
 */
export const loadConfiguration = async (
    directoryPath: string = process.cwd(),
    baseConfiguration: Configuration =
        packageConfiguration.configuration as unknown as Configuration
): Promise<Configuration> => {
    const configuration: Configuration = copy(baseConfiguration)

    for (const path of [
        'configuration.json', 'secure-configuration.json'
    ] as const) {
        const configurationPath: string = resolvePath(directoryPath, path)
        if (await isFile(configurationPath)) {
            const givenConfiguration: RecursivePartial<Configuration> =
                JSON.parse(
                    await readFile(configurationPath, {encoding: 'utf-8'})
                ) as RecursivePartial<Configuration>

            extend(
                true,
                modifyObject(configuration, givenConfiguration),
                givenConfiguration
            )
        }
    }

    const evaluationOptions = {
        scope: {
            ...UTILITY_SCOPE,
            configuration,
            environment: process.env
        }
    }

    const result: Configuration = await evaluateAsyncDynamicData<
        Configuration
    >(
        evaluateDynamicData<Configuration>(configuration, evaluationOptions),
        evaluationOptions
    )

    if (result.privateKeyPath && result.publicKeyPath)
        result.nodeServerOptions = {
            cert: await readFile(
                resolvePath(directoryPath, result.publicKeyPath)
            ),
            key: await readFile(
                resolvePath(directoryPath, result.privateKeyPath)
            ),
            ...result.nodeServerOptions
        }

    return result
}
/**
 * Reads the complete body of given parsed request and stores the raw request
 * (reconstructed header followed by the body) into its socket buffer. Only
 * this request's data is stored, so data of further requests sent on the same
 * connection can never be forwarded along with it.
 * @param request - Parsed incoming request.
 * @param maximalBodySize - Maximal number of body bytes to buffer. Larger
 * bodies reject with a "RequestTooLargeError". Not positive values disable the
 * limit.
 * @returns A promise resolving to the buffered request.
 */
export const bufferRequest = async (
    request: HTTPServerRequest, maximalBodySize = 0
): Promise<BufferedHTTPServerRequest> => {
    const limited = maximalBodySize > 0
    if (
        limited &&
        Number(request.headers['content-length'] ?? 0) > maximalBodySize
    )
        throw new RequestTooLargeError(maximalBodySize)

    const chunks: Array<Buffer> = []
    let size = 0
    for await (const chunk of request) {
        size += (chunk as Buffer).length
        if (limited && size > maximalBodySize)
            throw new RequestTooLargeError(maximalBodySize)

        chunks.push(chunk as Buffer)
    }
    const body: Buffer = Buffer.concat(chunks)

    /*
        NOTE: Node removes the chunked transfer encoding from the body, so the
        body has to be announced with its length instead.
    */
    const chunked = Boolean(request.headers['transfer-encoding'])
    let header =
        `${request.method} ${request.url} ` +
        `HTTP/${request.httpVersion}\r\n`
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
        const name: string = request.rawHeaders[index]
        if (
            chunked &&
            ['content-length', 'transfer-encoding'].includes(
                name.toLowerCase()
            )
        )
            continue

        header += `${name}: ${request.rawHeaders[index + 1]}\r\n`
    }
    if (chunked)
        header += `Content-Length: ${String(body.length)}\r\n`

    const bufferedRequest = request as BufferedHTTPServerRequest
    bufferedRequest.socket.buffer = {
        data: [Buffer.from(`${header}\r\n`), ...(body.length ? [body] : [])],
        finished: true
    }

    return bufferedRequest
}
/**
 * Waits until given request is fully buffered, determines its forwarder,
 * applies the forwarder's state apis and forwards the request.
 * @param request - Buffered client request.
 * @param response - Response to the client.
 * @param forwarders - Forwarders to choose from.
 * @param parseBody - Indicates whether to parse a json request body.
 * @returns A promise resolving when the request has been processed.
 */
export const handleRequest = async (
    request: BufferedHTTPServerRequest,
    response: HTTPServerResponse,
    forwarders: ResolvedForwarders,
    parseBody = false
): Promise<void> => {
    void log.info(
        `|${'-'.repeat(80 - 2)}|\nStart processing`,
        `${request.method} request: ${request.url}\n` +
        (request as unknown as string)
    )

    // NOTE: We have to wait until client request is fully buffered.
    for (
        let iteration = 0;
        iteration < (MAXIMAL_NUMBER_OF_ITERATIONS.value * 1000);
        iteration++
    ) {
        await timeout()

        if (request.socket.buffer.finished)
            break
    }

    if (parseBody)
        addParsedContentToRequest(request)

    let forwarder: null | ResolvedForwarder
    try {
        forwarder = determineForwarder(request, response, forwarders)
    } catch (error) {
        /*
            NOTE: Use expressions may guard requests, so failing ones never
            let a request pass.
        */
        void log.error(
            'Failed running use expression: answer with status code 500.',
            error
        )

        response.statusCode = 500
        response.end()

        return
    }

    if (forwarder === null) {
        void log.error('No forwarder found for given request:', request)

        response.statusCode = 502
        response.end()

        return
    }

    try {
        const {result, scope} =
            await applyStateAPIs(request, response, forwarder)
        if (result)
            await reverseProxyBufferedRequest(
                request, response, forwarder, scope
            )
    } catch (error) {
        void log.error(error)

        // NOTE: Tell the client if nothing has been answered yet.
        if (
            response.headersSent ||
            (response.socket as null | Partial<Socket>)?.bytesWritten
        )
            (response.socket as null | Socket)?.destroy()
        else {
            response.statusCode = 502
            response.end()
        }
    }

    void log.info(
        `\nEnd processing`,
        `${request.method} request: ${request.url}\n` +
        `${request as unknown as string}|${'-'.repeat(80 - 2)}|`
    )
}
/**
 * Creates a (not yet listening) server forwarding incoming requests.
 * @param configuration - Server configuration.
 * @param forwarders - Forwarders to use for incoming requests.
 * @returns The created server.
 */
export const createServer = (
    configuration: Configuration,
    forwarders: ResolvedForwarders =
    resolveForwarders(configuration.forwarders)
): Server => {
    /*
        NOTE: Backend responses are written to the client connection as they
        are, so a connection can only serve one request. Further requests on
        the same connection (keep-alive or pipelined) are never forwarded.
    */
    const usedSockets = new WeakSet<Socket>()
    /**
     * Buffers incoming requests and delegates them to the request handler.
     * @param request - Incoming request.
     * @param response - Response to the client.
     */
    const onIncomingMessage = (
        request: HTTPServerRequest, response: HTTPServerResponse
    ): void => {
        if (usedSockets.has(request.socket)) {
            void log.warn(
                'Ignore further request on the same connection:',
                `${request.method} ${request.url}`
            )

            return
        }
        usedSockets.add(request.socket)

        // NOTE: Directly answered requests have to close the connection too.
        response.setHeader('Connection', 'close')

        bufferRequest(request, configuration.maximalRequestBodySize)
            .then((bufferedRequest: BufferedHTTPServerRequest) =>
                handleRequest(
                    bufferedRequest,
                    response,
                    forwarders,
                    configuration.parseBody
                )
            )
            .catch((error: unknown): void => {
                if (
                    error instanceof RequestTooLargeError &&
                    !response.headersSent
                ) {
                    void log.warn(error.message)

                    response.statusCode = 413
                    response.end()

                    return
                }

                void log.error('Failed reading request:', error)

                request.socket.destroy()
            })
    }

    const secure = Boolean(
        configuration.publicKeyPath && configuration.privateKeyPath
    )

    const server: Server = {
        /*
            NOTE: Requests are forwarded as raw HTTP/1 data so encrypted
            connections can not use HTTP/2.
        */
        instance: (secure ?
            createHTTPSServer(
                configuration.nodeServerOptions,
                onIncomingMessage as unknown as RequestListener
            ) :
            createHTTP1Server(onIncomingMessage as unknown as RequestListener)
        ) as unknown as HTTPServer,
        streams: [],
        sockets: [],

        start: (): Promise<void> => new Promise((
            resolve: () => void, reject: (error: Error) => void
        ): void => {
            server.instance.once('error', reject)
            server.instance.listen(
                configuration.port,
                // NOTE: An empty host listens on all network interfaces.
                configuration.host || undefined,
                (): void => {
                    server.instance.off('error', reject)

                    void log.info(
                        `Listen on ${configuration.host || 'all interfaces'}` +
                        ` with port ${String(configuration.port)} for ` +
                        'incoming requests.'
                    )

                    resolve()
                }
            )
        }),
        stop: (): Promise<void> => new Promise((resolve: () => void): void => {
            server.instance.close((): void => {
                void log.info('Shut server down.')

                resolve()
            })

            for (const connections of [server.sockets, server.streams])
                for (const connection of [...connections])
                    connection.destroy()
        })
    }

    // NOTE: Encrypted connections provide their decrypted data separately.
    server.instance.on(
        secure ? 'secureConnection' : 'connection',
        (socket: BufferedSocket): void => {
            server.sockets.push(socket)

            // NOTE: Filled per request by "bufferRequest".
            socket.buffer = {data: [], finished: false}

            socket.on('close', () => {
                server.sockets.splice(server.sockets.indexOf(socket), 1)
            })
        }
    )

    server.instance.on(
        'stream',
        (stream: HTTPStream, headers: OutgoingHTTPHeaders) => {
            server.streams.push(stream)

            void log.info('Got stream', stream, headers)

            stream.on('close', () => {
                server.streams.splice(server.streams.indexOf(stream), 1)
            })
        }
    )

    return server
}
// endregion
export default reverseProxyBufferedRequest
