// Generated from Envelope.proto by scripts/generate-transport-protobuf.mjs.
// Do not edit manually.
export const envelopeSchema = {
    "nested": {
        "devshell": {
            "nested": {
                "transport": {
                    "nested": {
                        "Address": {
                            "fields": {
                                "host": {
                                    "type": "string",
                                    "id": 1
                                },
                                "port": {
                                    "type": "string",
                                    "id": 2
                                }
                            }
                        },
                        "Envelope": {
                            "fields": {
                                "source": {
                                    "type": "Address",
                                    "id": 1
                                },
                                "dest": {
                                    "type": "Address",
                                    "id": 2
                                },
                                "packet": {
                                    "type": "Packet",
                                    "id": 3
                                }
                            }
                        },
                        "Packet": {
                            "oneofs": {
                                "value": {
                                    "oneof": [
                                        "json",
                                        "streamData",
                                        "secure"
                                    ]
                                }
                            },
                            "fields": {
                                "json": {
                                    "type": "bytes",
                                    "id": 1
                                },
                                "streamData": {
                                    "type": "StreamData",
                                    "id": 2
                                },
                                "secure": {
                                    "type": "SecurePacket",
                                    "id": 3
                                }
                            }
                        },
                        "StreamData": {
                            "fields": {
                                "id": {
                                    "type": "string",
                                    "id": 1
                                },
                                "seq": {
                                    "type": "uint64",
                                    "id": 2
                                },
                                "data": {
                                    "type": "bytes",
                                    "id": 3
                                }
                            }
                        },
                        "SecurePacket": {
                            "oneofs": {
                                "body": {
                                    "oneof": [
                                        "init",
                                        "record"
                                    ]
                                }
                            },
                            "fields": {
                                "hops": {
                                    "type": "uint32",
                                    "id": 1
                                },
                                "init": {
                                    "type": "SecureInit",
                                    "id": 2
                                },
                                "record": {
                                    "type": "SecureRecord",
                                    "id": 3
                                }
                            }
                        },
                        "SecureInit": {
                            "fields": {
                                "sessionId": {
                                    "type": "bytes",
                                    "id": 1
                                },
                                "senderKey": {
                                    "type": "bytes",
                                    "id": 2
                                },
                                "encapsulatedKey": {
                                    "type": "bytes",
                                    "id": 3
                                },
                                "ciphertext": {
                                    "type": "bytes",
                                    "id": 4
                                }
                            }
                        },
                        "SecureRecord": {
                            "fields": {
                                "sessionId": {
                                    "type": "bytes",
                                    "id": 1
                                },
                                "sequence": {
                                    "type": "uint64",
                                    "id": 2
                                },
                                "ciphertext": {
                                    "type": "bytes",
                                    "id": 3
                                }
                            }
                        },
                        "SecureInitPayload": {
                            "fields": {
                                "credential": {
                                    "type": "string",
                                    "id": 1
                                },
                                "envelope": {
                                    "type": "bytes",
                                    "id": 2
                                }
                            }
                        },
                        "SecureRecordPayload": {
                            "fields": {
                                "envelope": {
                                    "type": "bytes",
                                    "id": 1
                                },
                                "credential": {
                                    "type": "string",
                                    "id": 2
                                }
                            }
                        }
                    }
                }
            }
        }
    }
} as const;
