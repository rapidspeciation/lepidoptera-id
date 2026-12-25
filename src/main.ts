import './styles/tokens.css'
import './styles/base.css'

import { createApp } from 'vue'
import App from './App.vue'
import { initAppState } from './lib/appState'

initAppState()
createApp(App).mount('#app')
