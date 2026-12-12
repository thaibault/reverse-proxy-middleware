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
    Level, Mapping, PlainObject, Primitive, UTILITY_SCOPE, UTILITY_SCOPE_VALUES
} from 'clientnode'
import type {
    Http2SecureServer as HTTPSecureServer,
    Http2Server as HttpServer,
    Http2ServerRequest,
    Http2ServerResponse,
    Http2Stream,
    OutgoingHttpHeaders
} from 'http2'
import type {ServerOptions as SecureServerOptions} from 'https'
import type {Socket as PlainSocket} from 'net'
import type {TLSSocket} from 'tls'
// endregion
export type HTTPServer = HttpServer | HTTPSecureServer
export type HTTPServerRequest = Http2ServerRequest
export type HTTPServerResponse = Http2ServerResponse
export type HTTPStream = Http2Stream

export type OutgoingHTTPHeaders = OutgoingHttpHeaders

export type Socket = PlainSocket | TLSSocket
export type ParsedContent = Array<PlainObject | Primitive> | PlainObject
export type BufferedSocket =
    Socket &
    {
        buffer: {
            body?: string
            content?: ParsedContent
            data: Array<Buffer>
            finished: boolean
        }
    }
export interface BufferedHTTPServerRequest extends HTTPServerRequest {
    socket: BufferedSocket
}

export type StringReplacer =
    (substring: string, ...parameters: Array<unknown>) => string

export interface EvaluationScopeStateAPI {
    configuration: ResolvedForwarder | ResolvedStateAPI
    error: Error | null
    response: (Response & {data: Mapping<unknown>}) | null
}
export type EvaluationScopeStateAPIs = Mapping<EvaluationScopeStateAPI>
export type EvaluationScope =
    typeof UTILITY_SCOPE &
    {
        data?: Mapping<unknown>
        error?: Error | null
        request?: HTTPServerRequest
        response?: HTTPServerResponse
        stateAPI?: EvaluationScopeStateAPI | null
        stateAPIs?: EvaluationScopeStateAPIs
    }
export type EvaluationParameters = [
    ...typeof UTILITY_SCOPE_VALUES,
    EvaluationScope['data'],
    EvaluationScope['error'],
    EvaluationScope['request'],
    EvaluationScope['response'],
    EvaluationScope['stateAPI'],
    EvaluationScope['stateAPIs']
]

/*
 * break (string)    -> Do not evaluate subsequent pre evaluations.
 * null or undefined -> Just jump to the next evaluation to run.
 * true (boolean)    -> Use this state api configuration. Run the configured
 *                      request.
 * false (boolean)   -> Do not use this state api and to not run subsequent pre
 *                      evaluations.
 * code (number)     -> Answer client request with provided http status code
 *                      and do not run any subsequent pre-evaluations,
 *                      state-api request or request forwarding to the
 *                      underlying backend.
 */
export type APIPreEvaluationResult =
    'break' | boolean | null | number | undefined
export type APIPreEvaluationExpression =
    string | ((...parameters: EvaluationParameters) => APIPreEvaluationResult)
/*
 * break (string)    -> Do not evaluate subsequent post evaluations.
 * null or undefined -> Just jump to the next evaluation to run.
 * code (number)     -> Answer client request with provided http status code
 *                      and do not run any subsequent post-evaluations,
 *                      state-api request or request forwarding to the
 *                      underlying backend.
 */
export type APIPostEvaluationResult = 'break' | null | number | undefined
export type APIPostEvaluationExpression =
    string | ((...parameters: EvaluationParameters) => APIPostEvaluationResult)
export interface APIExpressions {
    pre?: Array<APIPreEvaluationExpression> | APIPreEvaluationExpression
    post?: Array<APIPostEvaluationExpression> | APIPostEvaluationExpression
}
export interface StateAPI {
    data?: Mapping<unknown>
    name: string
    options?: RequestInit
    expressions?: APIExpressions
    url?: string
    urlExpression?: string | ((...parameters: EvaluationParameters) => string)
}
export interface ResolvedAPIExpressions {
    pre: Array<(...parameters: EvaluationParameters) => APIPreEvaluationResult>
    post: Array<(...parameters: EvaluationParameters) =>
        APIPostEvaluationResult>
}
export type ResolvedStateAPI =
    NonNullable<Omit<StateAPI, 'expressions' | 'urlExpression'>> &
    {
        expressions: ResolvedAPIExpressions
        urlExpression?: (...parameters: EvaluationParameters) => string
    }
export interface HeaderTransformation {
    source?: (
        string |
        RegExp |
        ((...parameters: EvaluationParameters) => RegExp | string)
    )
    target?: (
        string |
        ((...parameters: EvaluationParameters) =>
            string |
            ((substring: string, ...parameters: Array<unknown>) => string)
        )
    )
}
export interface ResolvedHeaderTransformation extends HeaderTransformation {
    sourceRun: (...parameters: EvaluationParameters) =>
        null | RegExp | string | undefined
    targetRun: (...parameters: EvaluationParameters) =>
        null | string | StringReplacer | undefined
}
export interface HeaderTransformations {
    retrieve?: Array<HeaderTransformation> | HeaderTransformation
    send?: Array<HeaderTransformation> | HeaderTransformation
}
export interface ResolvedHeaderTransformations {
    retrieve: Array<ResolvedHeaderTransformation>
    send: Array<ResolvedHeaderTransformation>
}
export interface Forwarder {
    headerTransformations?: HeaderTransformations
    host: string
    port?: number
    rejectUnauthorized?: boolean
    stateAPIs?: Array<StateAPI> | StateAPI
    tls?: boolean
    useExpression?: string | ((...parameters: EvaluationParameters) => boolean)
}
export interface Forwarders {
    base: Forwarder
    [key: string]: Partial<Forwarder>
}
export type ResolvedForwarder =
    NonNullable<Omit<
        Forwarder, 'headerTransformations' | 'stateAPIs' | 'useExpression'
    >> &
    {
        headerTransformations: ResolvedHeaderTransformations
        name: string
        stateAPIs: Array<ResolvedStateAPI>
        useExpression: (...parameters: EvaluationParameters) => boolean
    }
export type ResolvedForwarders = Mapping<ResolvedForwarder>

export interface Configuration {
    logLevel: Level

    privateKeyPath: string
    publicKeyPath: string

    nodeServerOptions: SecureServerOptions
    host: string
    port: number

    parseBody: boolean
    // NOTE: Not positive values disable the limit.
    maximalRequestBodySize: number
    forwarders: Forwarders
}
export type ResolvedConfiguration =
    Omit<Configuration, 'forwarders'> & {forwarders: ResolvedForwarders}

export interface Server {
    instance: HTTPServer
    streams: Array<HTTPStream>
    sockets: Array<Socket>

    start: () => Promise<void>
    stop: () => Promise<void>
}
