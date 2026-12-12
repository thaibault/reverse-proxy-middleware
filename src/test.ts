// #!/usr/bin/env babel-node
// -*- coding: utf-8 -*-
'use strict'
/* !
    region header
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
    APIPreEvaluationResult,
    BufferedHTTPServerRequest,
    Configuration,
    EvaluationParameters,
    Forwarders,
    HTTPServerResponse,
    ResolvedForwarder,
    ResolvedHeaderTransformation
} from './type'

import {
    copy, importFilesystemAPI, timeout, UTILITY_SCOPE_VALUES
} from 'clientnode'
import {testEach} from 'clientnode/test-helper'
import {mkdtemp, readFile, rm, writeFile} from 'fs/promises'
import {createServer as createHTTPServer} from 'http'
import {
    AddressInfo,
    connect,
    createServer as createNetServer,
    Server as NetServer,
    Socket
} from 'net'
import {tmpdir} from 'os'
import {join, resolve as resolvePath} from 'path'
import {PassThrough} from 'stream'
import {
    connect as connectSecure,
    createServer as createSecureNetServer,
    Server as SecureNetServer
} from 'tls'

import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    jest,
    test
} from '@jest/globals'

import packageConfiguration from '../package.json'

import reverseProxyBufferedRequest, {
    addParsedContentToRequest,
    applyStateAPIs,
    createServer,
    determineForwarder,
    handleRequest,
    loadConfiguration,
    log,
    resolveForwarders,
    transformHeaders
} from './helper'
// endregion
const {configuration: BASE_CONFIGURATION} = packageConfiguration

/**
 * Use expression always matching.
 * @returns Always "true".
 */
const positiveUseExpression = () => true

log.level = 'error'
// region mocks
/**
 * Creates a buffered request mock.
 * @param data - Raw request chunks.
 * @param headers - Request headers.
 * @returns Request mock.
 */
const createRequest = (
    data: Array<string> = [], headers: Record<string, string> = {}
): BufferedHTTPServerRequest => ({
    headers,
    socket: {
        buffer: {data: data.map((item) => Buffer.from(item)), finished: true}
    }
}) as unknown as BufferedHTTPServerRequest
/**
 * Creates a response mock with a mocked "end" method.
 * @param socket - Socket to use.
 * @returns Response mock.
 */
const createResponse = (
    socket: PassThrough = new PassThrough()
): HTTPServerResponse & {endMock: ReturnType<typeof jest.fn>} => {
    const endMock = jest.fn()

    return {
        end: endMock, endMock, socket, statusCode: 200
    } as unknown as HTTPServerResponse & {endMock: ReturnType<typeof jest.fn>}
}
/**
 * Resolves given forwarder configuration based on the base configuration
 * without state apis.
 * @param forwarder - Forwarder configuration.
 * @returns Resolved forwarder.
 */
const createForwarder = (
    forwarder: Forwarders[string] & Record<string, unknown>
): ResolvedForwarder => resolveForwarders({
    base: {...BASE_CONFIGURATION.forwarders.base, stateAPIs: []},
    test: forwarder
}).test
/*
    NOTE: "localhost" may resolve to an ipv6 address servers listen on while
    clients connect via ipv4 (e.g. in "node:lts" containers).
*/
const HOST = '127.0.0.1'
const PARAMETERS = [
    ...UTILITY_SCOPE_VALUES, null, null, null, null, null, {}
] as unknown as EvaluationParameters
// NOTE: Self-signed certificate for "localhost" with its private key.
const CERTIFICATE_PATH = resolvePath('test/certificate.pem')
const PRIVATE_KEY_PATH = resolvePath('test/key.pem')
/**
 * Determines a local port no server is listening on.
 * @returns A promise resolving to the port number.
 */
const getClosedPort = async (): Promise<number> => {
    const server = createNetServer()
    await new Promise<void>((resolve): void => {
        server.listen(0, HOST, resolve)
    })
    const {port} = server.address() as AddressInfo
    await new Promise((resolve): void => {
        server.close(resolve)
    })

    return port
}
// endregion
describe('helper', (): void => {
    /*
        NOTE: Errors raised by node's socket implementation are created in
        another realm, so "expect.any(Error)" can not match them.
    */
    const ANY_ERROR = expect.objectContaining({
        name: expect.stringMatching(/Error$/)
    }) as unknown as Error
    // NOTE: Expected error logs are asserted in the tests producing them.
    const logErrorSpy = jest.spyOn(log, 'error')

    beforeEach((): void => {
        logErrorSpy.mockResolvedValue(undefined)
    })
    afterEach((): void => {
        logErrorSpy.mockReset()
    })
    afterAll((): void => {
        logErrorSpy.mockRestore()
    })

    // region resolveForwarders
    testEach(
        'resolveForwarders',
        resolveForwarders,

        [{}, BASE_CONFIGURATION.forwarders],
        [
            {
                test: {
                    headerTransformations: {
                        retrieve: [],
                        send: []
                    },
                    host: 'host',
                    name: 'test',
                    port: 443,
                    rejectUnauthorized: false,
                    stateAPIs: [],
                    tls: true,
                    useExpression: positiveUseExpression
                }
            },
            {
                base: BASE_CONFIGURATION.forwarders.base,
                test: {host: 'host', useExpression: positiveUseExpression}
            }
        ]
    )
    test('resolveForwarders compiles expressions', (): void => {
        /**
         * Dummy source function.
         * @returns The string "a".
         */
        const sourceFunction = () => 'a'
        /**
         * Dummy target function.
         * @returns The string "b".
         */
        const targetFunction = () => 'b'
        const forwarder = createForwarder({
            headerTransformations: {
                retrieve: {source: /x/, target: targetFunction},
                send: [
                    {source: '"a" + "b"', target: '`c${1 + 1}`'},
                    {source: sourceFunction},
                    {}
                ]
            },
            stateAPIs: [
                {
                    expressions: {post: ['null'], pre: 'true'},
                    name: 'base',
                    url: 'http://base'
                },
                {
                    expressions: {
                        post: [() => null], pre: [() => true]
                    },
                    name: 'custom',
                    urlExpression: '"http://" + data.host',
                    data: {host: 'custom'}
                }
            ],
            useExpression: 'request === null'
        })

        expect(forwarder.headerTransformations.retrieve).toHaveLength(1)
        expect(forwarder.headerTransformations.retrieve[0].sourceRun(
            ...PARAMETERS
        )).toStrictEqual(/x/)
        expect(forwarder.headerTransformations.retrieve[0].targetRun)
            .toStrictEqual(targetFunction)

        const [compiled, functional, empty] =
            forwarder.headerTransformations.send
        expect(compiled.sourceRun(...PARAMETERS)).toStrictEqual('ab')
        expect(compiled.targetRun(...PARAMETERS)).toStrictEqual('c2')
        expect(functional.sourceRun).toStrictEqual(sourceFunction)
        expect(functional.targetRun(...PARAMETERS)).toStrictEqual('')
        expect(empty.sourceRun(...PARAMETERS)).toStrictEqual('')

        // NOTE: The base state api is only used as template.
        expect(forwarder.stateAPIs).toHaveLength(1)
        const [stateAPI] = forwarder.stateAPIs
        expect(stateAPI.name).toStrictEqual('custom')
        expect(stateAPI.url).toStrictEqual('http://base')
        // NOTE: Given expression lists replace the base ones.
        expect(stateAPI.expressions.pre).toHaveLength(1)
        expect(stateAPI.expressions.pre[0](...PARAMETERS)).toStrictEqual(true)
        expect(stateAPI.expressions.post).toHaveLength(1)
        expect(stateAPI.urlExpression?.(...[
            ...UTILITY_SCOPE_VALUES,
            {host: 'custom'}, null, null, null, null, {}
        ] as unknown as EvaluationParameters)).toStrictEqual('http://custom')

        expect(forwarder.useExpression(...PARAMETERS)).toStrictEqual(true)
    })
    test.each([
        {headerTransformations: {send: {source: '+'}}},
        {headerTransformations: {send: {target: '+'}}},
        {stateAPIs: {name: 'test', urlExpression: '+'}},
        {stateAPIs: {expressions: {pre: '+'}, name: 'test'}},
        {stateAPIs: {expressions: {post: '+'}, name: 'test'}},
        {useExpression: '+'}
    ])(
        'resolveForwarders throws on invalid expression (%p)',
        (forwarder): void => {
            expect((): ResolvedForwarder =>
                createForwarder(forwarder as Forwarders[string])
            ).toThrow()
        }
    )
    // endregion
    // region determineForwarder
    test('determineForwarder', (): void => {
        const forwarders = resolveForwarders({
            base: BASE_CONFIGURATION.forwarders.base,
            b: {useExpression: 'true'},
            a: {useExpression: 'false'},
            c: {useExpression: 'true'}
        })

        expect(determineForwarder(
            createRequest(), createResponse(), forwarders
        )?.name).toStrictEqual('b')
        expect(determineForwarder(
            createRequest(), createResponse(), {a: forwarders.a}
        )).toBeNull()
        expect(determineForwarder(createRequest(), createResponse(), {}))
            .toBeNull()
    })
    // endregion
    // region applyStateAPIs
    describe('applyStateAPIs', (): void => {
        const fetchSpy = jest.spyOn(globalThis, 'fetch')

        afterEach((): void => {
            fetchSpy.mockReset()
        })
        afterAll((): void => {
            fetchSpy.mockRestore()
        })

        test('without state apis', async (): Promise<void> => {
            expect(await applyStateAPIs(
                createRequest(), createResponse(), createForwarder({})
            )).toStrictEqual({result: true, scope: {}})
            expect(fetchSpy).not.toHaveBeenCalled()
        })
        test.each([
            [[false, true]],
            [['break', true]],
            [[null, undefined]]
        ])(
            'skips request for pre results %p',
            async (pre): Promise<void> => {
                const response = createResponse()
                const {result, scope} = await applyStateAPIs(
                    createRequest(),
                    response,
                    createForwarder({stateAPIs: {
                        expressions: {pre: pre.map((value) =>
                            typeof value === 'function' ?
                                value :
                                () => value as APIPreEvaluationResult
                        )},
                        name: 'test',
                        url: 'http://test'
                    }})
                )

                expect(result).toStrictEqual(true)
                expect(scope.test.response).toBeNull()
                expect(fetchSpy).not.toHaveBeenCalled()
            }
        )
        test('breaks request on pre status code', async (): Promise<void> => {
            const response = createResponse()

            expect((await applyStateAPIs(
                createRequest(),
                response,
                createForwarder({stateAPIs: {
                    expressions: {pre: '403'}, name: 'test'
                }})
            )).result).toStrictEqual(false)
            expect(response.statusCode).toStrictEqual(403)
            expect(response.endMock).toHaveBeenCalled()
            expect(fetchSpy).not.toHaveBeenCalled()
        })
        test.each([
            [{pre: () => {
                throw new Error('test')
            }}, null],
            [{post: () => {
                throw new Error('test')
            }, pre: 'true'}, null],
            [{pre: 'true'}, () => {
                throw new Error('test')
            }]
        ])(
            'answers 500 on failing expressions %#',
            async (expressions, urlExpression): Promise<void> => {
                fetchSpy.mockResolvedValue(new Response('plain'))
                const response = createResponse()

                const {result} = await applyStateAPIs(
                    createRequest(),
                    response,
                    createForwarder({stateAPIs: {
                        expressions,
                        name: 'test',
                        url: 'http://test',
                        ...(urlExpression ? {urlExpression} : {})
                    }})
                )

                expect(result).toStrictEqual(false)
                expect(response.statusCode).toStrictEqual(500)
                expect(response.endMock).toHaveBeenCalled()
                expect(logErrorSpy).toHaveBeenCalledTimes(1)
            }
        )
        test(
            'keeps the configured url between requests',
            async (): Promise<void> => {
                fetchSpy.mockImplementation(() =>
                    Promise.resolve(new Response('plain'))
                )
                const forwarder = createForwarder({stateAPIs: {
                    expressions: {pre: 'true'},
                    name: 'test',
                    url: 'http://fallback',
                    urlExpression: (...parameters: EvaluationParameters) =>
                        `http://test${(parameters[
                            UTILITY_SCOPE_VALUES.length + 2
                        ] as {url: string}).url}`
                }})

                const {scope} = await applyStateAPIs(
                    {...createRequest(), url: '/first'} as
                        unknown as BufferedHTTPServerRequest,
                    createResponse(),
                    forwarder
                )

                expect(fetchSpy).toHaveBeenCalledWith(
                    'http://test/first', undefined
                )
                expect(scope.test.configuration)
                    .toHaveProperty('url', 'http://test/first')
                expect(forwarder.stateAPIs[0].url)
                    .toStrictEqual('http://fallback')
            }
        )
        test(
            'runs request and evaluates json response',
            async (): Promise<void> => {
                fetchSpy.mockResolvedValue(Response.json({state: 'up'}))
                const post = jest.fn(() => 'break' as const)
                const skippedPost = jest.fn(() => null)

                const {result, scope} = await applyStateAPIs(
                    createRequest(),
                    createResponse(),
                    createForwarder({stateAPIs: {
                        data: {path: 'state'},
                        expressions: {
                            post: [() => null, post, skippedPost],
                            pre: [() => null, () => true]
                        },
                        name: 'test',
                        options: {method: 'POST'},
                        urlExpression: '`http://test/${data.path}`'
                    }})
                )

                expect(result).toStrictEqual(true)
                expect(fetchSpy).toHaveBeenCalledWith(
                    'http://test/state', {method: 'POST'}
                )
                expect(scope.test.response?.data)
                    .toStrictEqual({state: 'up'})
                expect(post).toHaveBeenCalled()
                expect(skippedPost).not.toHaveBeenCalled()
            }
        )
        test(
            'breaks request on post status code',
            async (): Promise<void> => {
                fetchSpy.mockResolvedValue(new Response('plain'))
                const response = createResponse()

                const {result, scope} = await applyStateAPIs(
                    createRequest(),
                    response,
                    createForwarder({stateAPIs: [
                        {
                            expressions: {
                                post: 'stateAPI.response.data === undefined ' +
                                    '? 503 : null',
                                pre: 'true'
                            },
                            name: 'first',
                            url: 'http://test'
                        },
                        {expressions: {pre: 'true'}, name: 'second'}
                    ]})
                )

                expect(result).toStrictEqual(false)
                expect(response.statusCode).toStrictEqual(503)
                expect(response.endMock).toHaveBeenCalled()
                expect(scope).not.toHaveProperty('second')
                expect(fetchSpy).toHaveBeenCalledTimes(1)
            }
        )
        test(
            'provides request and parsing errors to post expressions',
            async (): Promise<void> => {
                const errors: Array<Error | null | undefined> = []
                /**
                 * Post expression recording the error parameter.
                 * @param parameters - Evaluation parameters.
                 * @returns Always "null".
                 */
                const post = (...parameters: EvaluationParameters) => {
                    errors.push(parameters[
                        UTILITY_SCOPE_VALUES.length + 1
                    ] as Error | null | undefined)

                    return null
                }
                const forwarder = createForwarder({stateAPIs: {
                    expressions: {post, pre: 'true'},
                    name: 'test',
                    url: 'http://test'
                }})

                fetchSpy.mockRejectedValueOnce(new Error('request'))
                await applyStateAPIs(
                    createRequest(), createResponse(), forwarder
                )

                fetchSpy.mockResolvedValueOnce(new Response(
                    '{invalid', {headers: {'content-type': 'application/json'}}
                ))
                await applyStateAPIs(
                    createRequest(), createResponse(), forwarder
                )

                expect(errors).toHaveLength(2)
                expect(errors[0]?.message).toStrictEqual('request')
                expect(errors[1]?.name).toStrictEqual('SyntaxError')
            }
        )
    })
    // endregion
    // region addParsedContentToRequest
    test('addParsedContentToRequest', (): void => {
        const request = createRequest(
            ['POST / HTTP/1.1\r\n', 'host: a\r\n\r\n{"a": 2}'],
            {'content-type': 'application/json; charset=utf-8'}
        )
        addParsedContentToRequest(request)
        expect(request.socket.buffer.body).toStrictEqual('{"a": 2}')
        expect(request.socket.buffer.content).toStrictEqual({a: 2})

        const invalidRequest = createRequest(
            ['POST / HTTP/1.1\r\n\r\n{invalid'],
            {'content-type': 'application/json'}
        )
        addParsedContentToRequest(invalidRequest)
        expect(invalidRequest.socket.buffer.content).toBeUndefined()

        // NOTE: The body starts after the first blank line.
        const multilineRequest = createRequest(
            ['POST / HTTP/1.1\r\nhost: a\r\n\r\n', '{\n\n"a": "\\n\\n"}'],
            {'content-type': 'application/json'}
        )
        addParsedContentToRequest(multilineRequest)
        expect(multilineRequest.socket.buffer.content)
            .toStrictEqual({a: '\n\n'})

        const plainRequest = createRequest(['GET / HTTP/1.1\r\n\r\n{}'])
        addParsedContentToRequest(plainRequest)
        expect(plainRequest.socket.buffer).not.toHaveProperty('body')
    })
    // endregion
    // region transformHeaders
    /**
     * Creates a resolved header transformation returning given values.
     * @param source - Value the source function returns.
     * @param target - Value the target function returns.
     * @returns Header transformation.
     */
    const transformation = (
        source: unknown, target: unknown
    ): ResolvedHeaderTransformation => ({
        sourceRun: () => source,
        targetRun: () => target
    }) as unknown as ResolvedHeaderTransformation
    const HEADER = 'GET / HTTP/1.1\r\nhost: a\r\nx-remove: b\r\n\r\nbody'
    testEach<typeof transformHeaders>(
        'transformHeaders',
        transformHeaders,

        [HEADER, HEADER, [], PARAMETERS],
        [HEADER, HEADER, [transformation('', ' ')], PARAMETERS],
        [HEADER, HEADER, [transformation(null, undefined)], PARAMETERS],
        [
            'GET / HTTP/1.1\r\nhost: a\r\nx-remove: b\r\nx-add: c\r\n\r\nbody',
            HEADER,
            [transformation(undefined, 'x-add: c')],
            PARAMETERS
        ],
        [
            'GET / HTTP/1.1\r\nhost: a\r\nx-remove: b\r\nx-add: 2\r\n\r\nbody',
            HEADER,
            [transformation(
                null,
                (_substring: string, delimiter: string) =>
                    `x-add: ${String(delimiter.length)}`
            )],
            PARAMETERS
        ],
        [
            'GET / HTTP/1.1\r\nhost: a\r\n\r\nbody',
            HEADER,
            [transformation(/x-remove: [^\r]+\r\n/, '')],
            PARAMETERS
        ],
        [
            'GET / HTTP/1.1\r\nhost: c\r\nx-remove: b\r\n\r\nbody',
            HEADER,
            [
                transformation('host: a', 'host: c'),
                transformation(/x-unknown/, 'unused')
            ],
            PARAMETERS
        ],
        [
            HEADER,
            HEADER,
            [
                {
                    source: 'a',
                    sourceRun: () => {
                        throw new Error('test')
                    },
                    target: 'b',
                    targetRun: () => 'b'
                },
                {
                    sourceRun: () => {
                        throw new Error('test')
                    },
                    targetRun: () => ''
                }
            ],
            PARAMETERS
        ]
    )
    // endregion
    // region reverseProxyBufferedRequest
    describe('reverseProxyBufferedRequest', (): void => {
        const RESPONSE = 'HTTP/1.1 200 OK\r\nx-backend: yes\r\n\r\nbody'

        let backend: NetServer
        let port = 0
        const received: Array<string> = []
        const sockets: Array<Socket> = []

        beforeAll(async (): Promise<void> => {
            backend = createNetServer((socket: Socket): void => {
                sockets.push(socket)

                let content = ''
                socket.on('data', (data: Buffer): void => {
                    content += data.toString()

                    if (content.endsWith('second')) {
                        received.push(content)
                        socket.write(RESPONSE)
                    }
                })
            })
            await new Promise<void>((resolve): void => {
                backend.listen(0, HOST, resolve)
            })
            port = (backend.address() as AddressInfo).port
        })
        afterEach((): void => {
            received.length = 0
        })
        afterAll(async (): Promise<void> => {
            for (const socket of sockets)
                socket.destroy()

            await new Promise((resolve): void => {
                backend.close(resolve)
            })
        })

        /**
         * Reads the next data chunk from given socket.
         * @param socket - Socket to read from.
         * @returns A promise resolving to the read chunk as string.
         */
        const readResponse = (socket: PassThrough): Promise<string> =>
            new Promise((resolve): void => {
                socket.once('data', (data: Buffer): void => {
                    resolve(data.toString())
                })
            })
        /**
         * Reads all data from given socket until it gets ended.
         * @param socket - Socket to read from.
         * @returns A promise resolving to the read data.
         */
        const readAll = (socket: PassThrough): Promise<Buffer> =>
            new Promise((resolve): void => {
                const chunks: Array<Buffer> = []
                socket.on('data', (data: Buffer): void => {
                    chunks.push(data)
                })
                socket.on('end', (): void => {
                    resolve(Buffer.concat(chunks))
                })
            })

        test(
            'forwards with header transformations',
            async (): Promise<void> => {
                const clientSocket = new PassThrough()
                // NOTE: The test backend keeps its connections open.
                const responseContent = new Promise<string>((resolve): void => {
                    let content = ''
                    clientSocket.on('data', (data: Buffer): void => {
                        content += data.toString()
                        if (content.endsWith('body'))
                            resolve(content)
                    })
                })

                await reverseProxyBufferedRequest(
                    createRequest([
                        'GET / HTTP/1.0\r\nHost: proxy\r\n' +
                        'Connection: keep-alive\r\n\r\n',
                        'second'
                    ]),
                    createResponse(clientSocket),
                    createForwarder({
                        headerTransformations: {
                            retrieve: {
                                source: '"x-backend: yes"',
                                target: '"x-backend: no"'
                            },
                            send: {target: '"x-added: yes"'}
                        },
                        host: HOST,
                        port,
                        tls: false
                    }),
                    {}
                )

                expect(await responseContent).toStrictEqual(
                    'HTTP/1.1 200 OK\r\nx-backend: no\r\n\r\nbody'
                )
                expect(received).toStrictEqual([
                    // NOTE: Backend connections serve one request only.
                    `GET / HTTP/1.0\r\nHost: ${HOST}:${String(port)}` +
                    '\r\nConnection: close\r\nx-added: yes\r\n\r\nsecond'
                ])
            }
        )
        test(
            'transforms split headers and keeps binary bodies',
            async (): Promise<void> => {
                const body = Buffer.from([0x1f, 0x8b, 0x08, 0xff, 0x00, 0xe9])
                const binaryBackend = createNetServer((socket): void => {
                    socket.once('data', (): void => {
                        socket.write('HTTP/1.1 200 OK\r\nx-back')
                        setTimeout((): void => {
                            socket.end(Buffer.concat([
                                Buffer.from(
                                    'end: yes\r\ncontent-length: 6\r\n\r\n'
                                ),
                                body
                            ]))
                        }, 20)
                    })
                })
                await new Promise<void>((resolve): void => {
                    binaryBackend.listen(0, HOST, resolve)
                })

                const clientSocket = new PassThrough()
                const responseContent = readAll(clientSocket)
                const finished = reverseProxyBufferedRequest(
                    createRequest(['GET / HTTP/1.1\r\nhost: proxy\r\n\r\n']),
                    createResponse(clientSocket),
                    createForwarder({
                        headerTransformations: {retrieve: {
                            source: '"x-backend: yes"',
                            target: '"x-backend: no"'
                        }},
                        host: HOST,
                        port: (binaryBackend.address() as AddressInfo).port,
                        tls: false
                    }),
                    {}
                )

                const content = await responseContent
                await finished
                await new Promise((resolve): void => {
                    binaryBackend.close(resolve)
                })

                expect(content.subarray(0, content.length - 6).toString())
                    .toStrictEqual(
                        'HTTP/1.1 200 OK\r\nx-backend: no\r\n' +
                        'content-length: 6\r\n\r\n'
                    )
                expect(content.subarray(content.length - 6))
                    .toStrictEqual(body)
            }
        )
        test(
            'replaces every host header and only the request line version',
            async (): Promise<void> => {
                const clientSocket = new PassThrough()
                const responseContent = readResponse(clientSocket)

                const finished = reverseProxyBufferedRequest(
                    createRequest([
                        'GET / HTTP/1.1\r\nHost: proxy\r\nX-Note: HTTP/1.0' +
                        '\r\nhost: evil\r\nProxy-Authorization: secret' +
                        '\r\n\r\n',
                        'second'
                    ]),
                    createResponse(clientSocket),
                    createForwarder({host: HOST, port, tls: false}),
                    {}
                )

                await responseContent
                clientSocket.destroy()
                await finished

                expect(received).toStrictEqual([
                    `GET / HTTP/1.1\r\nHost: ${HOST}:${String(port)}` +
                    '\r\nX-Note: HTTP/1.0\r\nConnection: close\r\n\r\n' +
                    'second'
                ])
            }
        )
        test('pipes plain responses', async (): Promise<void> => {
            const clientSocket = new PassThrough()
            const responseContent = readResponse(clientSocket)

            const finished = reverseProxyBufferedRequest(
                createRequest(['GET / HTTP/1.1\r\nhost: proxy\r\n\r\nsecond']),
                createResponse(clientSocket),
                createForwarder({host: HOST, port, tls: false}),
                {}
            )

            expect(await responseContent).toStrictEqual(RESPONSE)

            // NOTE: Closing the client connection closes the backend one.
            clientSocket.destroy()
            await expect(finished).resolves.toBeUndefined()
        })
        test('rejects on connection errors', async (): Promise<void> => {
            const closedPort = await getClosedPort()

            await expect(reverseProxyBufferedRequest(
                createRequest(),
                createResponse(),
                createForwarder({
                    host: HOST, port: closedPort, tls: false
                }),
                {}
            )).rejects.toThrow()

            expect(logErrorSpy).toHaveBeenCalledTimes(1)
            expect(logErrorSpy).toHaveBeenCalledWith(
                'Proxy to server error', ANY_ERROR
            )
        })
        describe('with tls backend', (): void => {
            let secureBackend: SecureNetServer
            let securePort = 0

            beforeAll(async (): Promise<void> => {
                secureBackend = createSecureNetServer(
                    {
                        cert: await readFile(CERTIFICATE_PATH),
                        key: await readFile(PRIVATE_KEY_PATH)
                    },
                    (socket): void => {
                        socket.on('data', (): void => {
                            socket.end(RESPONSE)
                        })
                    }
                )
                await new Promise<void>((resolve): void => {
                    secureBackend.listen(0, HOST, resolve)
                })
                securePort = (secureBackend.address() as AddressInfo).port
            })
            afterAll(async (): Promise<void> => {
                await new Promise((resolve): void => {
                    secureBackend.close(resolve)
                })
            })

            test(
                'accepts self-signed certificates by default',
                async (): Promise<void> => {
                    const clientSocket = new PassThrough()
                    const responseContent = readResponse(clientSocket)

                    await reverseProxyBufferedRequest(
                        createRequest(['GET / HTTP/1.1\r\n\r\n']),
                        createResponse(clientSocket),
                        createForwarder({host: HOST, port: securePort}),
                        {}
                    )

                    expect(await responseContent).toStrictEqual(RESPONSE)
                }
            )
            test(
                'rejects unauthorized certificates if configured',
                async (): Promise<void> => {
                    await expect(reverseProxyBufferedRequest(
                        createRequest(['GET / HTTP/1.1\r\n\r\n']),
                        createResponse(),
                        createForwarder({
                            host: HOST,
                            port: securePort,
                            rejectUnauthorized: true
                        }),
                        {}
                    )).rejects.toThrow()

                    expect(logErrorSpy).toHaveBeenCalledWith(
                        'Proxy to server error', ANY_ERROR
                    )
                }
            )
        })
    })
    // endregion
    // region server
    describe('loadConfiguration', (): void => {
        let directoryPath = ''

        beforeAll(async (): Promise<void> => {
            await importFilesystemAPI()

            directoryPath = await mkdtemp(join(tmpdir(), 'rpm-test-'))
        })
        afterAll(async (): Promise<void> => {
            await rm(directoryPath, {force: true, recursive: true})
        })

        test('without configuration files', async (): Promise<void> => {
            expect(await loadConfiguration(directoryPath))
                .toStrictEqual({...BASE_CONFIGURATION, port: 8080})
        })
        test('with configuration files', async (): Promise<void> => {
            await writeFile(
                join(directoryPath, 'configuration.json'),
                JSON.stringify({
                    host: 'custom',
                    port: {__evaluate__: '2 * 1000'}
                })
            )
            await writeFile(
                join(directoryPath, 'secure-configuration.json'),
                JSON.stringify({
                    privateKeyPath: {
                        __evaluate__: '`${configuration.host}.key`'
                    }
                })
            )

            const configuration = await loadConfiguration(directoryPath)

            expect(configuration.host).toStrictEqual('custom')
            expect(configuration.port).toStrictEqual(2000)
            expect(configuration.privateKeyPath).toStrictEqual('custom.key')
            expect(configuration.forwarders)
                .toStrictEqual(BASE_CONFIGURATION.forwarders)
            // NOTE: Given base configuration should not be modified.
            expect(BASE_CONFIGURATION.host).toStrictEqual('')
        })
        test('loads key and certificate files', async (): Promise<void> => {
            await writeFile(
                join(directoryPath, 'secure-configuration.json'),
                JSON.stringify({
                    privateKeyPath: PRIVATE_KEY_PATH,
                    publicKeyPath: CERTIFICATE_PATH
                })
            )

            const configuration = await loadConfiguration(directoryPath)

            expect(configuration.nodeServerOptions).toStrictEqual({
                cert: await readFile(CERTIFICATE_PATH),
                key: await readFile(PRIVATE_KEY_PATH)
            })
        })
    })
    describe('handleRequest', (): void => {
        test('answers 502 without forwarder', async (): Promise<void> => {
            const response = createResponse()

            const request = createRequest()
            await handleRequest(request, response, {})

            expect(response.statusCode).toStrictEqual(502)
            expect(response.endMock).toHaveBeenCalled()
            expect(logErrorSpy).toHaveBeenCalledWith(
                'No forwarder found for given request:', request
            )
        })
        test(
            'answers 500 on failing use expressions',
            async (): Promise<void> => {
                const response = createResponse()

                await handleRequest(
                    createRequest(),
                    response,
                    {test: createForwarder({useExpression: () => {
                        throw new Error('test')
                    }})}
                )

                expect(response.statusCode).toStrictEqual(500)
                expect(response.endMock).toHaveBeenCalled()
            }
        )
        test(
            'parses body and applies state apis',
            async (): Promise<void> => {
                const request = createRequest(
                    ['POST / HTTP/1.1\r\n\r\n{"blocked": true}'],
                    {'content-type': 'application/json'}
                )
                const response = createResponse()

                await handleRequest(
                    request,
                    response,
                    {test: createForwarder({stateAPIs: {
                        expressions: {
                            pre: 'request.socket.buffer.content.blocked ' +
                                '? 403 : false'
                        },
                        name: 'test'
                    }})},
                    true
                )

                expect(request.socket.buffer.content)
                    .toStrictEqual({blocked: true})
                expect(response.statusCode).toStrictEqual(403)
            }
        )
        test(
            'waits for buffered request and survives proxy errors',
            async (): Promise<void> => {
                const request = createRequest(['GET / HTTP/1.1\r\n\r\n'])
                request.socket.buffer.finished = false
                setTimeout((): void => {
                    request.socket.buffer.finished = true
                })

                const response = createResponse()
                await expect(handleRequest(
                    request,
                    response,
                    {test: createForwarder({
                        host: HOST,
                        port: await getClosedPort(),
                        tls: false
                    })}
                )).resolves.toBeUndefined()

                // NOTE: Logged once by the proxy and once by the handler.
                expect(logErrorSpy).toHaveBeenCalledTimes(2)
                expect(logErrorSpy).toHaveBeenNthCalledWith(
                    1, 'Proxy to server error', ANY_ERROR
                )
                expect(logErrorSpy).toHaveBeenNthCalledWith(
                    2, ANY_ERROR
                )
                // NOTE: The client gets an answer.
                expect(response.statusCode).toStrictEqual(502)
                expect(response.endMock).toHaveBeenCalled()
            }
        )
    })
    describe('createServer', (): void => {
        /**
         * Creates a configuration based on the base configuration with a
         * random port.
         * @param configuration - Configuration to merge in.
         * @returns Configuration.
         */
        const getConfiguration = (
            configuration: Partial<Configuration> = {}
        ): Configuration => ({
            ...copy(BASE_CONFIGURATION as unknown as Configuration),
            port: 0,
            ...configuration
        })
        /*
            NOTE: Servers left open by a failing test would prevent jest from
            exiting.
        */
        const cleanups: Array<() => Promise<unknown>> = []
        afterEach(async (): Promise<void> => {
            await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
        })
        /**
         * Registers given server to be closed after the current test.
         * @param server - Server to close.
         * @param server.close - Method to close the server.
         * @param server.closeAllConnections - Optional method to close all
         * open connections.
         */
        const closeServerAfterTest = (server: {
            close: (callback: () => void) => unknown
            closeAllConnections?: () => void
        }): void => {
            cleanups.push((): Promise<void> => new Promise((resolve): void => {
                server.close((): void => {
                    resolve()
                })
                server.closeAllConnections?.()
            }))
        }

        test('creates a secure server', (): void => {
            expect(createServer(getConfiguration({
                privateKeyPath: 'key', publicKeyPath: 'certificate'
            })).instance.constructor.name).toStrictEqual('Server')
        })
        test(
            'listens on all interfaces or given host',
            async (): Promise<void> => {
                const server = createServer(getConfiguration())
                cleanups.push(server.stop)
                await server.start()

                expect((server.instance.address() as AddressInfo).address)
                    .toMatch(/^(::|0\.0\.0\.0)$/)

                const localServer =
                    createServer(getConfiguration({host: HOST}))
                cleanups.push(localServer.stop)
                await localServer.start()

                expect((localServer.instance.address() as AddressInfo).address)
                    .toStrictEqual(HOST)
            }
        )
        test('forwards requests to backend', async (): Promise<void> => {
            const backend = createHTTPServer((request, response): void => {
                response.setHeader('Connection', 'close')
                response.end(`backend: ${request.headers.host as string}`)
            })
            closeServerAfterTest(backend)
            await new Promise<void>((resolve): void => {
                backend.listen(0, HOST, resolve)
            })
            const backendPort = (backend.address() as AddressInfo).port

            const server = createServer(getConfiguration({forwarders: {
                base: {
                    ...BASE_CONFIGURATION.forwarders.base,
                    host: HOST,
                    port: backendPort,
                    stateAPIs: [],
                    tls: false
                },
                backend: {}
            }}))
            cleanups.push(server.stop)
            await server.start()

            // NOTE: The used port is already occupied now.
            const {port} = server.instance.address() as AddressInfo
            await expect(createServer(getConfiguration({port})).start())
                .rejects.toThrow()

            const client = connect(port, HOST)
            let content = ''
            client.on('data', (data: Buffer): void => {
                content += data.toString()
            })
            client.write(
                'GET / HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n'
            )
            await new Promise((resolve): void => {
                client.on('close', resolve)
            })

            expect(content).toMatch(/^HTTP\/1\.1 200 OK\r\n/)
            expect(content).toMatch(
                new RegExp(`backend: ${HOST}:${String(backendPort)}$`)
            )
        })
        test(
            'forwards encrypted requests to backend',
            async (): Promise<void> => {
                const backend = createHTTPServer((_request, response): void => {
                    response.setHeader('Connection', 'close')
                    response.end('backend')
                })
                closeServerAfterTest(backend)
                await new Promise<void>((resolve): void => {
                    backend.listen(0, HOST, resolve)
                })

                const server = createServer(getConfiguration({
                    forwarders: {
                        base: {
                            ...BASE_CONFIGURATION.forwarders.base,
                            host: HOST,
                            port: (backend.address() as AddressInfo).port,
                            stateAPIs: [],
                            tls: false
                        },
                        backend: {}
                    },
                    nodeServerOptions: {
                        cert: await readFile(CERTIFICATE_PATH),
                        key: await readFile(PRIVATE_KEY_PATH)
                    },
                    privateKeyPath: PRIVATE_KEY_PATH,
                    publicKeyPath: CERTIFICATE_PATH
                }))
                cleanups.push(server.stop)
                await server.start()

                const client = connectSecure({
                    host: HOST,
                    port: (server.instance.address() as AddressInfo).port,
                    rejectUnauthorized: false
                })
                let content = ''
                client.on('data', (data: Buffer): void => {
                    content += data.toString()
                })
                client.write(
                    'GET / HTTP/1.1\r\nHost: proxy\r\nConnection: close' +
                    '\r\n\r\n'
                )
                await new Promise((resolve): void => {
                    client.on('close', resolve)
                })

                expect(content).toMatch(/^HTTP\/1\.1 200 OK\r\n/)
                expect(content).toMatch(/backend$/)
            }
        )
        describe('request isolation', (): void => {
            const receivedRequests: Array<string> = []
            let backendPort = 0

            beforeEach(async (): Promise<void> => {
                receivedRequests.length = 0

                const backend = createHTTPServer((request, response): void => {
                    let body = ''
                    request.on('data', (data: Buffer): void => {
                        body += data.toString()
                    })
                    request.on('end', (): void => {
                        receivedRequests.push(
                            `${request.method as string} ` +
                            (request.url as string) +
                            (body ? ` ${body}` : '')
                        )
                        response.end(`backend: ${request.url as string}`)
                    })
                })
                closeServerAfterTest(backend)
                await new Promise<void>((resolve): void => {
                    backend.listen(0, HOST, resolve)
                })
                backendPort = (backend.address() as AddressInfo).port
            })

            /**
             * Starts a proxy forwarding to the test backend which blocks
             * requests to "/admin".
             * @param port - Backend port to forward to.
             * @returns A promise resolving to the proxy's port.
             */
            const startProxy = async (
                port: number = backendPort
            ): Promise<number> => {
                const server = createServer(getConfiguration({forwarders: {
                    base: {
                        ...BASE_CONFIGURATION.forwarders.base,
                        host: HOST,
                        port,
                        stateAPIs: [],
                        tls: false
                    },
                    backend: {stateAPIs: [{
                        expressions: {
                            pre: 'request.url === "/admin" ? 403 : false'
                        },
                        name: 'guard'
                    }]}
                }}))
                cleanups.push(server.stop)
                await server.start()

                return (server.instance.address() as AddressInfo).port
            }
            /**
             * Sends given raw chunks to given port and collects the answer
             * until the connection gets closed (or a timeout occurs).
             * @param port - Port to connect to.
             * @param chunks - Raw chunks to send one after another.
             * @returns A promise resolving to the received content.
             */
            const send = (
                port: number, chunks: Array<string>
            ): Promise<string> => new Promise((resolve): void => {
                const client = connect(port, HOST)
                let content = ''
                client.on('data', (data: Buffer): void => {
                    content += data.toString()
                })
                client.on('error', (): void => {
                    // Ignore connection resets.
                })
                const timer = setTimeout((): void => {
                    client.destroy()
                    resolve(`${content}[timeout]`)
                }, 1000)
                client.on('close', (): void => {
                    clearTimeout(timer)
                    resolve(content)
                })

                void (async (): Promise<void> => {
                    for (const chunk of chunks) {
                        client.write(chunk)
                        await timeout(50)
                    }
                })()
            })

            test(
                'does not forward pipelined requests',
                async (): Promise<void> => {
                    const content = await send(await startProxy(), [
                        'GET /public HTTP/1.1\r\nHost: proxy\r\n\r\n' +
                        'GET /admin HTTP/1.1\r\nHost: proxy\r\n\r\n'
                    ])

                    expect(content).toMatch(/^HTTP\/1\.1 200 OK\r\n/)
                    expect(content).toMatch(/backend: \/public$/)
                    expect(receivedRequests).toStrictEqual(['GET /public'])
                }
            )
            test(
                'forwards body chunks arriving later',
                async (): Promise<void> => {
                    const content = await send(await startProxy(), [
                        'POST /data HTTP/1.1\r\nHost: proxy\r\n' +
                        'Content-Length: 4\r\n\r\n',
                        'late'
                    ])

                    expect(content).toMatch(/backend: \/data$/)
                    expect(receivedRequests).toStrictEqual(['POST /data late'])
                }
            )
            test('forwards chunked bodies', async (): Promise<void> => {
                const content = await send(await startProxy(), [
                    'POST /data HTTP/1.1\r\nHost: proxy\r\n' +
                    'Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n',
                    '0\r\n\r\n'
                ])

                expect(content).toMatch(/backend: \/data$/)
                expect(receivedRequests).toStrictEqual(['POST /data hello'])
            })
            test(
                'answers 413 for too large bodies',
                async (): Promise<void> => {
                    const server = createServer(getConfiguration({
                        forwarders: {
                            base: {
                                ...BASE_CONFIGURATION.forwarders.base,
                                host: HOST,
                                port: backendPort,
                                stateAPIs: [],
                                tls: false
                            },
                            backend: {}
                        },
                        maximalRequestBodySize: 4
                    }))
                    cleanups.push(server.stop)
                    await server.start()
                    const {port} = server.instance.address() as AddressInfo

                    expect(await send(port, [
                        'POST /data HTTP/1.1\r\nHost: proxy\r\n' +
                        'Content-Length: 5\r\n\r\nhello'
                    ])).toMatch(/^HTTP\/1\.1 413 Payload Too Large\r\n/)
                    expect(await send(port, [
                        'POST /data HTTP/1.1\r\nHost: proxy\r\n' +
                        'Transfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n',
                        '3\r\ndef\r\n0\r\n\r\n'
                    ])).toMatch(/^HTTP\/1\.1 413 Payload Too Large\r\n/)
                    expect(await send(port, [
                        'POST /data HTTP/1.1\r\nHost: proxy\r\n' +
                        'Content-Length: 4\r\n\r\nfine'
                    ])).toMatch(/backend: \/data$/)
                    expect(receivedRequests).toStrictEqual(['POST /data fine'])
                }
            )
            test(
                'answers and closes keep-alive connections',
                async (): Promise<void> => {
                    const port = await startProxy()

                    const content = await send(port, [
                        'GET /first HTTP/1.1\r\nHost: proxy\r\n\r\n'
                    ])
                    expect(content).toMatch(/^HTTP\/1\.1 200 OK\r\n/)
                    expect(content).toMatch(/backend: \/first$/)

                    // NOTE: Blocked requests are closed as well.
                    expect(await send(port, [
                        'GET /admin HTTP/1.1\r\nHost: proxy\r\n\r\n'
                    ])).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/)

                    expect(receivedRequests).toStrictEqual(['GET /first'])
                }
            )
            test(
                'answers 502 if backend is not reachable',
                async (): Promise<void> => {
                    const content = await send(
                        await startProxy(await getClosedPort()),
                        ['GET / HTTP/1.1\r\nHost: proxy\r\n\r\n']
                    )

                    expect(content).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/)
                }
            )
        })
        test('stop closes open connections', async (): Promise<void> => {
            const server = createServer(getConfiguration())
            cleanups.push(server.stop)
            await server.start()
            const connected = new Promise((resolve): void => {
                server.instance.once('connection', resolve)
            })

            const client = connect(
                (server.instance.address() as AddressInfo).port, HOST
            )
            // NOTE: Destroying the connection resets the client socket.
            client.on('error', (): void => {
                // Ignore connection resets.
            })
            await connected
            const closed = new Promise((resolve): void => {
                client.on('close', resolve)
            })
            expect(server.sockets).toHaveLength(1)

            await server.stop()
            await closed
        })
    })
    // endregion
})
