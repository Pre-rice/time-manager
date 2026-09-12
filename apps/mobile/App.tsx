import { StatusBar } from 'expo-status-bar'
import { StyleSheet, Text, View } from 'react-native'
import { resolveApiBase } from './src/api.js'

/**
 * Android 端入口 —— P0 骨架。
 *
 * 这里刻意只显示「配置是否就绪」，不做任何业务 ——
 * 移动端 UI 是**单独实现的一份**（见 ARCHITECTURE.md 客户端节），
 * 视图设计本身还是「暂定」状态（留到 P1-C/D 前的专门设计阶段），
 * 所以现在写任何界面都是浪费。
 *
 * 唯一有意义的验证：**契约与配置能在这里被读到**。
 */
export default function App() {
  let apiStatus: string
  try {
    apiStatus = resolveApiBase()
  } catch (error) {
    // 配置缺失时如实显示，不显示一个假的成功状态
    apiStatus = error instanceof Error ? error.message : String(error)
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Time Manager</Text>
      <Text style={styles.subtitle}>P0 骨架 —— 界面设计留待 P1-D</Text>
      <View style={styles.box}>
        <Text style={styles.label}>API 基地址</Text>
        <Text style={styles.value}>{apiStatus}</Text>
      </View>
      <StatusBar style="auto" />
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 8,
  },
  title: {
    fontSize: 24,
    fontWeight: '600',
  },
  subtitle: {
    fontSize: 14,
    color: '#666',
    marginBottom: 16,
  },
  box: {
    alignSelf: 'stretch',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#ccc',
    borderRadius: 8,
    padding: 12,
    gap: 4,
  },
  label: {
    fontSize: 12,
    color: '#666',
  },
  value: {
    fontSize: 14,
    fontFamily: 'monospace',
  },
})
