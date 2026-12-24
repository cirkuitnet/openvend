import 'package:web_socket_channel/web_socket_channel.dart';

/// The browser adds the session cookie by itself, and doesn't allow other headers.
WebSocketChannel openWebSocket(Uri uri, Map<String, String> headers) => WebSocketChannel.connect(uri);
