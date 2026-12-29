import { render } from 'preact';
import { App } from './app';
import './mock.css';
import './styles.css';

render(<App />, document.getElementById('app')!);
