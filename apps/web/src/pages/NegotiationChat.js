import React, { useEffect, useState, useRef } from "react";
import { useParams } from "react-router-dom";
import axios from "axios";
import { io } from "socket.io-client";
import { useToast } from "../components/Toast";
import "./NegotiationChat.css";

const API_URL = process.env.REACT_APP_API_URL;
const SOCKET_URL = API_URL;

async function fetchNegotiation(id) {
  const res = await axios.get(`${API_URL}/api/negotiations/${id}`);
  return res.data;
}

function formatMessage(text) {
  if (!text) return "";
  let clean = text.replace(/[*#]+/g, "");
  clean = clean.replace(/\n{2,}/g, "___PARA___");
  clean = clean.replace(/([^\n])\n([^\n\-\u2022\d])/g, "$1 $2");
  clean = clean.replace(/([^\n])\n([A-Za-z])/g, "$1 $2");
  clean = clean.replace(/___PARA___/g, "\n\n");
  clean = clean.replace(/(\n|^)(\d+\.)/g, "\n$2");
  clean = clean.replace(/(\n|^)- /g, "\n- ");
  return clean.trim();
}

function formatRelativeTime(timestamp) {
  if (!timestamp) return "";
  const now = new Date();
  const then = new Date(timestamp);
  const diffMs = now - then;
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return "Just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return then.toLocaleDateString();
}

export default function NegotiationChat() {
  const { negotiationId } = useParams();
  const toast = useToast();
  const [negotiation, setNegotiation] = useState(null);
  const [userType, setUserType] = useState("");
  const [messageText, setMessageText] = useState("");
  const [chatHistory, setChatHistory] = useState([]);
  const [concluded, setConcluded] = useState(false);
  const [aiGreetingSent, setAIGreetingSent] = useState(false);
  const [socketConnected, setSocketConnected] = useState(false);
  const [aiTyping, setAiTyping] = useState(false);
  const [supplierTyping, setSupplierTyping] = useState(false);
  const messagesEndRef = useRef();
  const socketRef = useRef();
  const typingTimeout = useRef();

  useEffect(() => {
    fetchNegotiation(negotiationId).then(data => {
      setNegotiation(data);
      setChatHistory(data.chat_history || []);
      if (data.status === "concluded") setConcluded(true);

      if (!aiGreetingSent && (data.chat_history || []).length === 0) {
        const items = data.target_details?.items || [];
        let itemLines = [];
        for (let item of items) {
          itemLines.push(
            `\u2022 Item: ${item.name || "(unspecified)"}\n` +
            `  Target price: ${item.targetPrice || "-"}${item.currency ? " " + item.currency : ""}\n` +
            `  Quoted price: ${item.quotedPrice || "-"}${item.currency ? " " + item.currency : ""}\n` +
            `  Target terms: ${item.paymentTerms || "-"}, ${item.freightTerms || "-"}, ${item.warrantyTerms || "-"}`
          );
        }
        const breakdown = itemLines.length > 0 ? `\n\n${itemLines.join("\n\n")}` : "";

        const autoMessage = {
          sender: "buyer",
          text: `Thank you for your proposal on the subject. We have thoroughly reviewed the proposal and would like to request you to consider our targets and the following:${breakdown}`,
          timestamp: new Date().toISOString(),
        };
        setAIGreetingSent(true);
        setTimeout(() => {
          if (socketRef.current) {
            socketRef.current.emit("chatMessage", {
              negotiationId: data.id,
              messageObj: autoMessage,
            });
          }
        }, 400);
      }
    }).catch(() => {
      toast.error("Failed to load negotiation. Please check the URL.");
    });
    // eslint-disable-next-line
  }, [negotiationId, aiGreetingSent]);

  useEffect(() => {
    const socket = io(SOCKET_URL, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      timeout: 10000
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setSocketConnected(true);
      socket.emit("joinNegotiation", {
        negotiationId,
        userType: userType || "guest"
      });
    });

    socket.on('connect_error', () => {
      setSocketConnected(false);
    });

    socket.on('disconnect', () => {
      setSocketConnected(false);
    });

    socket.on("chatMessage", msg => {
      setChatHistory(prev => [...prev, msg]);
      setAiTyping(false);
    });

    socket.on("aiTyping", ({ typing }) => {
      setAiTyping(typing);
    });

    socket.on("userTyping", ({ userType: typer, typing }) => {
      if (typer === "supplier") setSupplierTyping(typing);
    });

    socket.on("negotiationConcluded", ({ closer, time }) => {
      setConcluded(true);
      setChatHistory(prev => [
        ...prev,
        {
          sender: "system",
          text: `Negotiation concluded by ${closer} at ${new Date(time).toLocaleString()}`,
          timestamp: time
        }
      ]);
      toast.info("Negotiation has been concluded.");
    });

    return () => {
      socket.disconnect();
    };
    // eslint-disable-next-line
  }, [negotiationId, userType]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatHistory, aiTyping]);

  const handleTyping = () => {
    if (socketRef.current && userType) {
      socketRef.current.emit("typing", { negotiationId, userType, typing: true });
      clearTimeout(typingTimeout.current);
      typingTimeout.current = setTimeout(() => {
        socketRef.current.emit("typing", { negotiationId, userType, typing: false });
      }, 2000);
    }
  };

  const sendMessage = () => {
    if (!messageText.trim() || concluded) return;
    const msgObj = {
      sender: userType,
      text: messageText,
      timestamp: new Date().toISOString()
    };
    socketRef.current.emit("chatMessage", {
      negotiationId, messageObj: msgObj
    });
    if (socketRef.current) {
      socketRef.current.emit("typing", { negotiationId, userType, typing: false });
    }
    setMessageText("");
  };

  const conclude = () => {
    if (concluded) return;
    socketRef.current.emit("concludeNegotiation", {
      negotiationId,
      closer: userType
    });
  };

  const downloadPDF = () => {
    const url = `${API_URL}/api/negotiations/${negotiationId}/export-pdf`;
    window.open(url, "_blank");
  };

  if (!negotiation)
    return (
      <div className="responsive-container">
        <div className="chat-loading">
          <div className="chat-loading-spinner"></div>
          <span>Loading negotiation...</span>
        </div>
      </div>
    );

  const supplierName = negotiation.target_details?.supplierName || "";
  const buyerName = negotiation.target_details?.buyerName || "AI Bot";
  const isConcluded = negotiation.status === "concluded" || concluded;

  return (
    <div className="chat-container">
      {/* Connection Status - subtle indicator */}
      <div className={`connection-indicator ${socketConnected ? 'connected' : 'disconnected'}`}>
        <span className="connection-dot"></span>
        <span>{socketConnected ? "Connected" : "Reconnecting..."}</span>
      </div>

      {/* Title Section */}
      <h1 className="chat-title">
        {negotiation.name}
        {supplierName && (
          <span className="chat-supplier-name">&mdash; {supplierName}</span>
        )}
      </h1>

      <div className="chat-subtitle">
        <span className={`status-chip ${isConcluded ? 'concluded' : 'active'}`}>
          {isConcluded ? "Concluded" : "Active"}
        </span>
        <span className="supplier-info">
          Supplier: <b>{supplierName}</b>
        </span>
      </div>

      <button onClick={downloadPDF} className="download-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
        Download Full Negotiation as PDF
      </button>

      {/* UserType Picker */}
      {!userType && (
        <div className="user-type-selector">
          <label className="user-type-label">
            Please select who you are to start chatting:
          </label>
          <select
            onChange={e => setUserType(e.target.value)}
            value={userType}
            className="user-type-select"
          >
            <option value="">-- Select Your Role --</option>
            <option value="buyer">Buyer</option>
            <option value="supplier">Supplier</option>
          </select>
        </div>
      )}

      {/* Chat Bubble Area */}
      <div className="chat-messages">
        {chatHistory.map((msg, idx) => {
          const isSupplier = msg.sender === "supplier";
          const isSystem = msg.sender === "system";
          const senderLabel = isSystem
            ? "System"
            : isSupplier
              ? `Supplier: ${supplierName || "Supplier"}`
              : `${buyerName || "AI Bot"} - AI Bot`;

          if (isSystem) {
            return (
              <div key={idx} className="message-system">
                {msg.text}
              </div>
            );
          }

          return (
            <div key={idx} className="message-row" style={{justifyContent: isSupplier ? "flex-end" : "flex-start"}}>
              <div className={`message-bubble ${isSupplier ? 'supplier' : 'ai'}`}>
                <div className="message-sender">{senderLabel}</div>
                <div className="message-text">
                  {formatMessage(msg.text)}
                </div>
                <div className="message-timestamp" title={msg.timestamp ? new Date(msg.timestamp).toLocaleString() : ""}>
                  {formatRelativeTime(msg.timestamp)}
                </div>
              </div>
            </div>
          );
        })}

        {/* Typing Indicators */}
        {aiTyping && (
          <div className="message-row" style={{justifyContent: "flex-start"}}>
            <div className="message-bubble ai typing-bubble">
              <div className="message-sender">{buyerName} - AI Bot</div>
              <div className="typing-indicator">
                <span></span><span></span><span></span>
              </div>
            </div>
          </div>
        )}

        {supplierTyping && (
          <div className="message-row" style={{justifyContent: "flex-end"}}>
            <div className="message-bubble supplier typing-bubble">
              <div className="message-sender">Supplier: {supplierName}</div>
              <div className="typing-indicator">
                <span></span><span></span><span></span>
              </div>
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Chat Input Bar */}
      {!concluded && userType && (
        <div className="chat-input-container">
          <input
            className="chat-input"
            disabled={!userType}
            placeholder="Type a message..."
            value={messageText}
            onChange={e => {
              setMessageText(e.target.value);
              handleTyping();
            }}
            onKeyDown={e => e.key === "Enter" && sendMessage()}
          />
          <button
            className="chat-send-btn"
            onClick={sendMessage}
            disabled={!userType || !messageText.trim()}
          >
            Send
          </button>
          <button onClick={conclude} className="chat-conclude-btn">
            Conclude
          </button>
        </div>
      )}

      {concluded && (
        <div className="concluded-message">
          Negotiation has ended.
        </div>
      )}
    </div>
  );
}
