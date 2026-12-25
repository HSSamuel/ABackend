const { createServer } = require("http");
const Client = require("socket.io-client");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { initializeSocket, closeSocket } = require("../services/socketService");

// Mocks
jest.mock("../config/firebase", () => ({
  apps: [],
  messaging: jest.fn(() => ({
    sendEachForMulticast: jest.fn().mockResolvedValue({
      failureCount: 0,
      responses: [],
    }),
  })),
}));
jest.mock("../models/UserAuth");
jest.mock("../models/UserProfile");
jest.mock("../models/Group");
jest.mock("../models/Conversation");
jest.mock("../models/CallLog");
jest.mock("../utils/logger", () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock("../utils/notificationHandler", () => ({
  sendPersonalNotification: jest.fn().mockResolvedValue(undefined),
  sendBroadcastNotification: jest.fn().mockResolvedValue(undefined),
}));

const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const Group = require("../models/Group");
const CallLog = require("../models/CallLog");

describe("Socket.io Integration Tests", () => {
  let server, clientSocketA, clientSocketB;
  let tokenA, tokenB;
  let port;
  const TEST_SECRET = "test_secret_key_123";

  const userA = {
    _id: new mongoose.Types.ObjectId().toString(),
    name: "Alice",
  };
  const userB = {
    _id: new mongoose.Types.ObjectId().toString(),
    name: "Bob",
  };

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_SECRET;
    process.env.USE_REDIS = "false";

    tokenA = jwt.sign({ _id: userA._id, tv: 0, type: "access" }, TEST_SECRET);
    tokenB = jwt.sign({ _id: userB._id, tv: 0, type: "access" }, TEST_SECRET);

    server = createServer();
    await initializeSocket(server, []);
    await new Promise((resolve) => server.listen(0, resolve));
    port = server.address().port;
  });

  afterAll(async () => {
    await closeSocket();
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();

    UserAuth.findById.mockImplementation((id) => ({
      _id: id,
      isVerified: true,
      fcmTokens: [],
      select: jest.fn().mockResolvedValue({ _id: id, isVerified: true }),
    }));
    UserAuth.findByIdAndUpdate.mockResolvedValue({});

    Group.find.mockReturnValue({
      select: jest.fn().mockResolvedValue([]),
    });

    const mockProfile = {
      fullName: "Test User",
      profilePicture: "pic.jpg",
    };
    UserProfile.findOne.mockReturnValue({
      select: jest.fn().mockReturnValue(
        Object.assign(Promise.resolve(mockProfile), {
          lean: jest.fn().mockResolvedValue(mockProfile),
        }),
      ),
    });

    CallLog.create.mockImplementation((data) =>
      Promise.resolve({
        ...data,
        _id: new mongoose.Types.ObjectId().toString(),
      }),
    );

    const mockActiveLog = {
      _id: new mongoose.Types.ObjectId().toString(),
      caller: userA._id,
      receiver: userB._id,
      channelName: "call_test_123",
      status: "initiated",
      startTime: new Date(),
      save: jest.fn().mockResolvedValue(true),
    };

    CallLog.findOne.mockReturnValue({
      sort: jest.fn().mockReturnValue(
        Object.assign(Promise.resolve(mockActiveLog), {
          select: jest.fn().mockResolvedValue(mockActiveLog),
          lean: jest.fn().mockResolvedValue(mockActiveLog),
        }),
      ),
    });

    CallLog.exists.mockResolvedValue(null);

    CallLog.findOneAndUpdate.mockImplementation((query, update) => {
      const nextStatus = update?.$set?.status || update?.status || "ended";
      const result = {
        ...mockActiveLog,
        status: nextStatus,
        duration: nextStatus === "ended" ? 12 : 0,
        createdAt: new Date(),
      };
      return {
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(result),
        }),
        lean: jest.fn().mockResolvedValue(result),
      };
    });
  });

  afterEach(() => {
    if (clientSocketA && clientSocketA.connected) clientSocketA.disconnect();
    if (clientSocketB && clientSocketB.connected) clientSocketB.disconnect();
  });

  const connectClient = (token) => {
    return new Promise((resolve, reject) => {
      const client = new Client(`http://localhost:${port}`, {
        auth: { token },
        transports: ["websocket"],
        forceNew: true,
        reconnection: false,
      });
      client.on("connect", () => resolve(client));
      client.on("connect_error", (err) => reject(err));
    });
  };

  test("should authenticate and connect successfully", async () => {
    clientSocketA = await connectClient(tokenA);
    expect(clientSocketA.connected).toBe(true);
  });

  test("should broadcast user_status_update when user comes online", (done) => {
    connectClient(tokenB).then((socketB) => {
      clientSocketB = socketB;

      socketB.on("user_status_update", (data) => {
        try {
          if (data.userId === userA._id && data.isOnline === true) {
            done();
          }
        } catch (error) {
          done(error);
        }
      });

      connectClient(tokenA).then((sock) => {
        clientSocketA = sock;
      });
    });
  }, 10000);

  describe("Agora Call Signaling Flow", () => {
    beforeEach(async () => {
      clientSocketA = await connectClient(tokenA);
      clientSocketB = await connectClient(tokenB);
    });

    test("User A initiates call -> User B receives 'incoming_call'", (done) => {
      const channelName = "call_test_123";

      clientSocketB.on("incoming_call", (data) => {
        try {
          expect(data.callerId).toBe(userA._id);
          expect(data.channelName).toBe(channelName);
          expect(data.callerData.callerName).toBe("Test User");
          done();
        } catch (error) {
          done(error);
        }
      });

      clientSocketA.emit("initiate_call", {
        targetUserId: userB._id,
        channelName,
        callerData: { isVideoCall: false, isGroupCall: false },
      });
    });

    test("User B answers -> User A receives 'call_answered'", (done) => {
      const channelName = "call_test_123";

      clientSocketA.on("call_answered", (data) => {
        try {
          expect(data.channelName).toBe(channelName);
          done();
        } catch (error) {
          done(error);
        }
      });

      clientSocketB.emit("answer_call", {
        targetUserId: userA._id,
        channelName,
      });
    });

    test("User A ends call -> User B receives 'call_ended'", (done) => {
      const channelName = "call_test_123";

      clientSocketB.on("call_ended", (data) => {
        try {
          expect(data.channelName).toBe(channelName);
          done();
        } catch (error) {
          done(error);
        }
      });

      clientSocketA.emit("end_call", {
        targetUserId: userB._id,
        channelName,
      });
    });

    test("Rejects initiate_call when channelName already exists", (done) => {
      CallLog.exists.mockResolvedValueOnce({ _id: "existing_log_id" });

      clientSocketA.emit(
        "initiate_call",
        {
          targetUserId: userB._id,
          channelName: "call_duplicate_123",
          callerData: { isVideoCall: false, isGroupCall: false },
        },
        (ack) => {
          try {
            expect(ack).toEqual({
              ok: false,
              reason: "channel_already_used",
            });
            expect(CallLog.create).not.toHaveBeenCalled();
            done();
          } catch (error) {
            done(error);
          }
        },
      );
    });

    test("Blocks duplicate or unauthorized answer_call when atomic transition fails", (done) => {
      CallLog.findOneAndUpdate.mockReturnValueOnce({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(null),
        }),
      });

      let answered = false;
      clientSocketA.on("call_answered", () => {
        answered = true;
      });

      clientSocketB.emit("answer_call", {
        targetUserId: userA._id,
        channelName: "call_test_123",
      });

      setTimeout(() => {
        try {
          expect(answered).toBe(false);
          done();
        } catch (error) {
          done(error);
        }
      }, 250);
    });
  });
});